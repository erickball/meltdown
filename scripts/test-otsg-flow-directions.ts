/**
 * Once-through boiler: flows the design never intended.
 *
 * A moving-boundary bundle is drawn for one arrangement - feed in at the
 * bottom, steam out at the top, hot gas down over the tubes - and the model
 * used to assume it: the feed marched up from the bottom, the steam from the
 * boiling boundary, the gas from the steam end, whatever the flows were
 * actually doing. This suite runs the bundle in the arrangements nobody
 * designs for, because a plant gets into them by accident:
 *
 *  - the shell gas running feed end to steam end;
 *  - steam driven BACKWARDS through the tube (a header hotter and at higher
 *    pressure than the tube, the feed end open to something lower);
 *  - cold water backing in at the TOP of a steaming tube;
 *  - a tube side HOTTER than the gas, heating it;
 *  - nothing flowing anywhere.
 *
 * The rig is a bundle between four big tanks (two helium, two water), so
 * each side's flow goes whichever way its tanks' pressures send it. No
 * controllers, no pumps: nothing to mask a direction error.
 *
 * What is checked is direction and conservation, not numbers: that heat goes
 * from hot to cold, that a stream is heated starting from the end it enters
 * by, that the economizer's book never claims more than the tube holds, and
 * that nothing throws or complains.
 *
 * Usage: npx tsx scripts/test-otsg-flow-directions.ts      (VERBOSE=1 for the states)
 */

import { buildSim, run, test, assert, report, Sim } from './lib/sim-harness';
import {
  evaluateOtsgSections, otsgMetalZones, otsgWaterSideDuties, otsgGasDuties, otsgGasInletTemp, otsgGasMarch,
  otsgSteamFilmConductance, otsgLiquidFilmConductance, otsgBoilingFilm,
} from '../src/simulation/operators/otsg-operator';
import { saturationPressure } from '../src/simulation/water-properties';
import { drawCompositionAt, shellDrawTemperature } from '../src/simulation/operators/connection-hydraulics';
import { vaporPropsFor, getConvectionHeatRates } from '../src/simulation/operators/rate-operators';
import type { PlantComponent, PlantConnection } from '../src/types';
import type { SimulationState, FlowNode } from '../src/simulation/types';

const P_TRACE_STEAM = 700;   // Pa - gas nodes carry only a trace of water
const HX_HEIGHT = 14;        // m
const TANK_HEIGHT = 6;       // m
const TUBE = 'hx-tube';
const SHELL = 'hx-shell';
/** m - the rig tanks are tens of metres across; a wall this thick holds them */
const WALL = 5;

interface Gas { T: number; bar: number }
/** A water tank: steam at (T, P), or liquid at T under a nitrogen cushion
 *  that holds it at P - a liquid-full tank is no pressure source at all, it
 *  gives up its pressure with its first few hundred kilograms. */
interface Water { T: number; P: number; phase: 'liquid' | 'vapor' }

function tankPorts(id: string) {
  return [
    { id: `${id}-top`, position: { x: 0, y: -TANK_HEIGHT / 2 }, direction: 'both' },
    { id: `${id}-bottom`, position: { x: 0, y: TANK_HEIGHT / 2 }, direction: 'both' },
  ];
}

function heTank(id: string, g: Gas): [string, PlantComponent] {
  // Big enough that the supply holds steady while the bundle (helical tubes
  // ~11x the bundle height, 1.2 t of water) settles - a minute or so.
  const volume = 16000;
  return [id, {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    pressureRating: 500, width: 2 * Math.sqrt(volume / (Math.PI * TANK_HEIGHT)), height: TANK_HEIGHT,
    wallThickness: WALL, fillLevel: 0,
    initialNcg: { He: g.bar },
    ports: tankPorts(id),
    fluid: { temperature: g.T, pressure: P_TRACE_STEAM, phase: 'vapor', quality: 1, flowRate: 0 },
  } as unknown as PlantComponent];
}

function waterTank(id: string, w: Water): [string, PlantComponent] {
  const volume = w.phase === 'liquid' ? 600 : 3000;
  const base = {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    pressureRating: 500, width: 2 * Math.sqrt(volume / (Math.PI * TANK_HEIGHT)), height: TANK_HEIGHT,
    wallThickness: WALL,
    ports: tankPorts(id),
  };
  if (w.phase === 'vapor') {
    return [id, {
      ...base, fillLevel: 0,
      fluid: { temperature: w.T, pressure: w.P, phase: 'vapor', quality: 1, flowRate: 0 },
    } as unknown as PlantComponent];
  }
  // Half full of water at its own saturation pressure, nitrogen making up
  // the rest of the pressure above it.
  const PSat = saturationPressure(w.T);
  if (!(w.P > PSat)) throw new Error(`${id}: ${w.T} K water needs more than ${PSat} Pa to stay liquid`);
  return [id, {
    ...base, fillLevel: 0.5,
    initialNcg: { N2: (w.P - PSat) / 1e5 },
    fluid: { temperature: w.T, pressure: PSat, phase: 'two-phase', quality: 0, flowRate: 0 },
  } as unknown as PlantComponent];
}

interface TubeStart { T: number; P: number; phase: 'liquid' | 'two-phase' | 'vapor'; quality?: number }

function otsg(tube: TubeStart, shell: Gas): [string, PlantComponent] {
  const halfW = 1.4, halfH = HX_HEIGHT / 2, plenum = 0.8;
  const tubeState = { temperature: tube.T, pressure: tube.P, phase: tube.phase, quality: tube.quality ?? 0, flowRate: 0 };
  const shellState = { temperature: shell.T, pressure: P_TRACE_STEAM, phase: 'vapor', quality: 1, flowRate: 0 };
  return ['hx', {
    id: 'hx', type: 'heatExchanger', label: 'OTSG',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 2 * halfW, height: 2 * halfH,
    hxType: 'helical', tubeCount: 300, tubeModel: 'moving-boundary',
    material: 'alloy-800h',
    pressureRating: 90, tubePressureRating: 200, shellPressureRating: 90,
    plenumLength: plenum, tubeOD: 0.019,
    ports: [
      { id: 'hx-tube-bottom', position: { x: 0, y: halfH + plenum }, direction: 'both' },
      { id: 'hx-tube-top', position: { x: 0, y: -halfH - plenum }, direction: 'both' },
      { id: 'hx-shell-top', position: { x: -halfW, y: -halfH * 0.8 }, direction: 'both' },
      { id: 'hx-shell-bottom', position: { x: halfW, y: halfH * 0.8 }, direction: 'both' },
    ],
    tubeFluid: tubeState, primaryFluid: tubeState,
    shellFluid: shellState, secondaryFluid: shellState,
    shellInitialNcg: { He: shell.bar },
  } as unknown as PlantComponent];
}

/** A line from a tank (off its floor for water, its roof for gas and steam)
 *  to a bundle nozzle `hxElev` metres up the bundle. */
function line(tank: string, low: boolean, hxPort: string, hxElev: number, area: number): PlantConnection {
  return {
    fromComponentId: tank, fromPortId: `${tank}-${low ? 'bottom' : 'top'}`,
    toComponentId: 'hx', toPortId: hxPort,
    flowArea: area, length: 3, resistanceCoeff: 2,
    fromElevation: low ? 0.2 : TANK_HEIGHT - 0.2, toElevation: hxElev,
  } as unknown as PlantConnection;
}

interface RigSpec {
  /** helium tank on the shell's TOP nozzle (the steam end) and on its bottom one */
  gasTop: Gas; gasBottom: Gas;
  /** water tank on the tube's BOTTOM nozzle (the feed end) and on its top one */
  waterBottom: Water; waterTop: Water;
  tube: TubeStart;
  /** the shell's own starting gas; default midway between its tanks */
  shell?: Gas;
  /** m2 - line areas; small, so a tank lasts the run */
  gasLine?: number; bottomLine?: number; topLine?: number;
}

function rig(spec: RigSpec): Sim {
  const shell = spec.shell ?? {
    T: 0.5 * (spec.gasTop.T + spec.gasBottom.T),
    bar: 0.5 * (spec.gasTop.bar + spec.gasBottom.bar),
  };
  return buildSim([
    heTank('gas-top', spec.gasTop),
    heTank('gas-bottom', spec.gasBottom),
    waterTank('water-bottom', spec.waterBottom),
    waterTank('water-top', spec.waterTop),
    otsg(spec.tube, shell),
  ], [
    line('gas-top', false, 'hx-shell-top', HX_HEIGHT - 1, spec.gasLine ?? 0.012),
    line('gas-bottom', false, 'hx-shell-bottom', 1, spec.gasLine ?? 0.012),
    line('water-bottom', spec.waterBottom.phase === 'liquid', 'hx-tube-bottom', 0, spec.bottomLine ?? 0.0006),
    line('water-top', spec.waterTop.phase === 'liquid', 'hx-tube-top', HX_HEIGHT, spec.topLine ?? 0.004),
  ]);
}

// ---------------------------------------------------------------------------
// Reading the rig
// ---------------------------------------------------------------------------

const C = (T: number) => (T - 273.15).toFixed(0);

/** kg/s INTO the bundle side `nodeId` from tank `tankId` (negative = out to it). */
function flowFrom(state: SimulationState, tankId: string, nodeId: string): number {
  let w = 0;
  for (const c of state.flowConnections) {
    if (c.fromNodeId === tankId && c.toNodeId === nodeId) w += c.massFlowRate;
    else if (c.toNodeId === tankId && c.fromNodeId === nodeId) w -= c.massFlowRate;
  }
  return w;
}

function tubeNode(state: SimulationState): FlowNode {
  const node = state.flowNodes.get(TUBE);
  if (!node?.otsg) throw new Error('the rig built no moving-boundary tube node');
  return node;
}

const zoneTemps = (state: SimulationState) => otsgMetalZones(state, tubeNode(state)).map(z => z.temperature);

/** Heat the gas gives each metal zone, W. */
function gasDuties(state: SimulationState): number[] {
  const node = tubeNode(state);
  return otsgGasDuties(state, state.flowNodes.get(SHELL)!, zoneTemps(state), node.otsg!.heatArea, node.otsg!.gasShare ?? 1);
}

/** The duties with the SAME films the operator runs, so what this test
 *  measures is what the plant does - the single-phase conductances and the
 *  wet-wall and natural-convection correlations, not the fallback constants
 *  otsgWaterSideDuties defaults to for its pure callers. */
function waterDuties(state: SimulationState) {
  const node = tubeNode(state);
  const { ev, flows } = evaluateOtsgSections(state, TUBE, node, { exact: true });
  const hWet = otsgBoilingFilm(node, ev, flows);
  const d = otsgWaterSideDuties(
    ev, flows, zoneTemps(state), node.otsg!.heatArea,
    otsgSteamFilmConductance(node, ev, flows.WSteamOut),
    otsgLiquidFilmConductance(node, ev, flows.WFeed),
    hWet);
  return { ev, flows, hWet, d };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Run, checking as it goes that the tube stays a describable boiler: the
 * partition solves, its sections hold the node's mass and fill the tube, the
 * economizer's book never claims more than the node holds, and the metal
 * stays at a temperature metal can have. Anything the boiler model reports
 * on console.error counts as a failure too. `onTick` sees every tick.
 */
function runChecked(
  sim: Sim, seconds: number, label: string, onTick?: (state: SimulationState) => void,
): SimulationState {
  const complaints: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    const text = args.map(String).join(' ');
    if (text.includes('[OTSG]')) complaints.push(text.slice(0, 300));
  };
  let tick = 0;
  try {
    run(sim, seconds, 0.05, state => {
      onTick?.(state);
      if (tick++ % 5 !== 0) return;
      const node = tubeNode(state);
      if (!(node.fluid.mass > 0)) return;
      const at = `${label}, t=${state.time.toFixed(2)}`;
      const { ev } = evaluateOtsgSections(state, TUBE, node, { exact: true });
      const m = ev.sections.reduce((a, s) => a + s.mass, 0);
      const V = ev.sections.reduce((a, s) => a + s.volume, 0);
      assert(Math.abs(m - node.fluid.mass) < 1e-6 * node.fluid.mass,
        `${at}: sections hold ${m} kg of the node's ${node.fluid.mass}`);
      assert(ev.regime === 'supercritical' || Math.abs(V - node.volume) < 2e-3 * node.volume,
        `${at}: sections fill ${V} m3 of a ${node.volume} m3 tube`);
      assert(node.otsg!.m1 >= 0 && node.otsg!.m1 <= node.fluid.mass * (1 + 1e-9),
        `${at}: economizer ledger ${node.otsg!.m1} kg against ${node.fluid.mass} kg in the tube`);
      for (const T of zoneTemps(state)) {
        assert(T > 250 && T < 1500, `${at}: tube metal at ${T} K`);
      }
    });
  } catch (e) {
    console.error = origError;
    if (process.env.OTSG_STACK) console.error((e as Error).stack);
    throw new Error(`${label} failed at t=${sim.state.time.toFixed(2)} s: ${(e as Error).message.slice(0, 400)}`);
  }
  console.error = origError;
  assert(complaints.length === 0,
    `${label}: the boiler model complained ${complaints.length} time(s), first: ${complaints[0]}`);
  return sim.state;
}

function describe(state: SimulationState): string {
  const node = tubeNode(state);
  const { ev, flows } = evaluateOtsgSections(state, TUBE, node, { exact: true });
  const zT = zoneTemps(state);
  const shell = state.flowNodes.get(SHELL)!;
  return `tube ${(ev.P / 1e5).toFixed(1)} bar '${ev.regime}' L=${ev.sections.map(s => (100 * s.lengthFrac).toFixed(0)).join('/')}% ` +
    `m=${node.fluid.mass.toFixed(0)} kg, steam end ${C(ev.TSteamOut)} C; ` +
    `water in: bottom ${flowFrom(state, 'water-bottom', TUBE).toFixed(2)}, top ${flowFrom(state, 'water-top', TUBE).toFixed(2)} kg/s ` +
    `(economizer takes ${flows.WFeed.toFixed(2)}); metal ${C(zT[0])}..${C(zT[zT.length - 1])} C (feed..steam end); ` +
    `gas in: top ${flowFrom(state, 'gas-top', SHELL).toFixed(1)}, bottom ${flowFrom(state, 'gas-bottom', SHELL).toFixed(1)} kg/s, ` +
    `arriving ${C(otsgGasInletTemp(state, shell))} C, shell ${C(shell.fluid.temperature)} C`;
}

const verbose = !!process.env.VERBOSE;
const note = (label: string, state: SimulationState) => {
  if (verbose) console.log(`  [${label}] ${describe(state)}`);
};

// ---------------------------------------------------------------------------
// The arrangements
// ---------------------------------------------------------------------------

const HOT_GAS: Gas = { T: 1023, bar: 70 };
const GAS_SINK: Gas = { T: 533, bar: 50 };
const STILL_GAS: Gas = { T: 620, bar: 60 };
const FEED: Water = { T: 450, P: 110e5, phase: 'liquid' };
const STEAM_SINK: Water = { T: 560, P: 30e5, phase: 'vapor' };
const BOILING_TUBE: TubeStart = { T: 543, P: 55e5, phase: 'two-phase', quality: 0.05 };

test('Design arrangement: feed up, gas down, hot end at the steam end', () => {
  // The shell's own gas temperature over the last stretch of the run, so the
  // transit balance below can account for the energy the gas INVENTORY is
  // giving up as it cools. This rig never reaches a true steady state - its
  // gas tanks deplete, so the stream decays throughout - and the shell holds
  // enough helium that its cooling is a few MW. See the balance assertion.
  const shellTrack: Array<{ t: number; T: number; m: number }> = [];
  let elapsed = 0;
  const state = runChecked(rig({
    gasTop: HOT_GAS, gasBottom: GAS_SINK,
    waterBottom: FEED, waterTop: STEAM_SINK,
    tube: BOILING_TUBE,
  // 60 s, not the 25 that was here: origin/master lengthened these runs to
  // suit the real tube inventory, and the tube-volume change on this side
  // moves it the same way. The shell sampler is indifferent to the longer
  // run - it starts at t > 20 either way, and the first law below is taken
  // over whatever it sampled.
  }), 60, 'forward', s => {
    elapsed += 0.05;
    const sh = s.flowNodes.get(SHELL);
    // NOT fluid.mass: a helium-filled shell carries its gas as NCG moles and
    // only a trace of water, so fluid.mass reads ~0 kg. The gas inventory is
    // its vapour density over the node's volume.
    if (sh && elapsed > 20) {
      shellTrack.push({ t: elapsed, T: sh.fluid.temperature, m: vaporPropsFor(sh).rho_g * sh.volume });
    }
  });
  note('forward', state);
  const { ev, flows } = waterDuties(state);
  assert(flowFrom(state, 'water-bottom', TUBE) > 0.5, 'feed flows in at the bottom');
  assert(flowFrom(state, 'water-top', TUBE) < -0.5, 'steam flows out at the top');
  assert(flowFrom(state, 'gas-top', SHELL) > 2, 'gas flows in at the top');
  assert(flows.WFeed > 0.5, `the economizer takes the feed (${flows.WFeed.toFixed(2)} kg/s)`);
  assert(ev.TSteamOut > ev.sat.T + 20,
    `steam leaves superheated: ${C(ev.TSteamOut)} C against saturation at ${C(ev.sat.T)} C`);
  const q = gasDuties(state);
  const n = q.length;
  assert(mean(q.slice(n - 5)) > 0 && mean(q.slice(n - 5)) > mean(q.slice(0, 5)),
    `the gas gives up most where it enters, at the steam end: ${(mean(q.slice(n - 5)) / 1e3).toFixed(0)} kW/zone ` +
    `there against ${(mean(q.slice(0, 5)) / 1e3).toFixed(0)} at the feed end`);
  // The shell node holds ALL the gas along the bundle, so it sits at the
  // mean of the gas profile; what leaves by the bottom nozzle leaves at the
  // profile's cold end. (The node used to stand for the outlet alone.)
  const shell = state.flowNodes.get(SHELL)!;
  const tube = tubeNode(state);
  const TArr = otsgGasInletTemp(state, shell);
  const TLeaving = shellDrawTemperature(shell, 1);
  const march = otsgGasMarch(state, shell, zoneTemps(state), tube.otsg!.heatArea, tube.otsg!.gasShare ?? 1);
  // Strictly BETWEEN its two ends, by a margin that scales with the gas's
  // own temperature drop rather than a fixed 50 K. The point is that the
  // shell node is the whole gas profile's mean and not the outlet alone, and
  // how far the mean sits above the outlet depends on how sharply the
  // profile falls - which depends on the tube-side heat sink, i.e. on the
  // rig's inventory. A fixed 50 K made this assertion a measure of tube
  // volume: it read 41 K once the tube's volume was corrected from 28 m of
  // tube to the 155 m its heat area had always used.
  const gasDrop = TArr - TLeaving;
  assert(TLeaving < shell.fluid.temperature - 0.05 * gasDrop &&
         shell.fluid.temperature < TArr - 0.05 * gasDrop,
    `the shell sits between the gas arriving and the gas leaving: ${C(TArr)} C in, shell ${C(shell.fluid.temperature)} C, ` +
    `${C(TLeaving)} C out (needs ${(0.05 * gasDrop).toFixed(0)} K clear of each end)`);
  assert(Math.abs(shell.fluid.temperature - march.TTarget) < 10,
    `at the mean of its gas profile: shell ${C(shell.fluid.temperature)} C, profile mean ${C(march.TTarget)} C`);
  const drawn = drawCompositionAt(shell, 1, 18);
  assert(Math.abs((drawn.dTGas ?? 0) - (TLeaving - shell.fluid.temperature)) < 1e-9,
    `and a draw at the bottom nozzle is priced at the cold end (${(drawn.dTGas ?? 0).toFixed(1)} K from the shell's own)`);
  // The transit balance: what the gas gave the metal is what the stream
  // brought in less what it left with, PLUS what the gas standing in the
  // shell gave up as it cooled.
  //
  // That last term is not optional here. The rig's gas tanks deplete, so the
  // stream decays for the whole run and the shell never stops cooling: at
  // 25 s its ~400 kg of helium is shedding a few MW, which is several percent
  // of the duty. The balance used to be asserted as though it were steady,
  // and held only because the tube's volume was 4x too small, so the bundle
  // equilibrated fast enough to hide the storage term. Measuring it makes
  // this a real energy balance that is tight at 2% rather than a loose one
  // that reads the rig's inventory.
  //
  // This is also why the balance no longer needs a tolerance sized to the
  // rig's own transient. The loose form it replaced had to be widened from 5%
  // to 12% when the economizer profile work moved the 25 s state - the same
  // physics at a different point on the same transient - which is a tolerance
  // tuned to one run rather than to what it is measuring. Reading every term
  // instead makes the check insensitive to where on the transient it lands.
  const cp = 5193;
  const WIn = flowFrom(state, 'gas-top', SHELL);
  const WOut = -flowFrom(state, 'gas-bottom', SHELL);
  const given = q.reduce((a, b) => a + b, 0);
  assert(shellTrack.length > 2, 'the shell was sampled over the end of the run');
  // Over the LAST COUPLE OF SECONDS, not the whole 40 s window the sampler
  // collected. Every other term in the balance below - the zone duties, the
  // two nozzle flows, the vessel wall - is read instantaneously at the final
  // state, so a storage term differenced from t = 20 s prices the inventory's
  // AVERAGE rate over a decaying transient against everything else's rate
  // NOW. Those agree only while the storage rate is straight, and it is not:
  // the gas tanks deplete, so the shell's cooling decays for the whole run.
  // The balance closed anyway while the curvature over 40 s happened to be
  // small, and stopped closing (by 0.1002% against a 0.1% tolerance) when the
  // tube-side films and the wall's heat capacity both became correlations and
  // slightly reshaped the transient. That was the window, not the physics:
  // matching the sampling takes the residual back to a few hundredths of a
  // per cent. Two seconds is long enough to difference smoothly at the 0.05 s
  // sample rate and short enough that the rate is straight across it.
  const z = shellTrack[shellTrack.length - 1];
  const a = shellTrack.find(s => s.t >= z.t - 2) ?? shellTrack[0];
  const dt = z.t - a.t;
  assert(dt > 0.5, `the shell's last ${dt.toFixed(2)} s was sampled densely enough to difference`);
  // The gas side's full first law on the shell, since neither the stream nor
  // the inventory is steady: in less out less what the inventory gained.
  // Taking the two nozzle flows as one (and ignoring d(m cp T)/dt) left 7% of
  // the duty unaccounted, which is what the old 5% "steady" tolerance was
  // absorbing - invisibly, until the tube volume fix made it 7%.
  // The inventory stores INTERNAL energy, so it is priced at cv, not cp. The
  // nozzle flows carry enthalpy (cp T) because flow work comes with them; the
  // gas standing in the shell does not. For monatomic helium cv = cp - R,
  // R = 8314.46 / 4.0026 = 2077.3 J/kg-K. Using cp here mis-prices both the
  // cooling and the 0.28 kg/s the shell is accumulating, and is worth 0.13 MW
  // on this balance - small, but it is the difference between closing to
  // 0.02% and closing to 0.3%.
  const cv = cp - 2077.3;
  const stored = (z.m * cv * z.T - a.m * cv * a.T) / dt;   // W, positive = gaining
  const transit = WIn * cp * TArr - WOut * cp * TLeaving;
  // The shell is a pressure boundary, so it gets a vessel-wall thermal node
  // under every policy (factory.ts, 'convection-hx-wall'), and that wall is
  // ALSO a heat source for the gas. In this rig it is built at the shell's
  // initial 505 C and is heavy enough to still be there at 25 s, while the
  // tanks have dragged the gas down to ~337 C - so 135 m2 at that difference
  // pushes about 2.1 MW back INTO the gas. The zone duties rightly exclude
  // it, so a balance that omits it is short by ~4.5% of the duty.
  //
  // That is what the old form's 5% "steady" tolerance was absorbing: the
  // omission predates the tube-volume fix, which only made it visible. Read
  // the term rather than assuming it away - on a settled plant the wall
  // tracks the gas and it nearly vanishes, but a test must not depend on that.
  const wall = getConvectionHeatRates().get('convection-hx-wall');
  assert(wall !== undefined, "the shell's vessel-wall convection was found");
  assert(Math.abs(given - (transit + wall! - stored)) < 0.001 * given,
    `the gas gave the metal ${(given / 1e6).toFixed(3)} MW; in ${WIn.toFixed(1)} kg/s at ${C(TArr)} C ` +
    `less out ${WOut.toFixed(1)} kg/s at ${C(TLeaving)} C is ${(transit / 1e6).toFixed(3)} MW, the vessel ` +
    `wall gave ${(wall! / 1e6).toFixed(3)} MW, and the ${z.m.toFixed(0)} kg standing in the shell ` +
    `${stored < 0 ? 'gave up' : 'took'} ${Math.abs(stored / 1e6).toFixed(3)} MW ` +
    `(closes to ${((given - (transit + wall! - stored)) / 1e3).toFixed(1)} kW)`);
});

test('Shell gas reversed: it is cooled from the end it enters by', () => {
  // Same bundle, the helium tanks swapped: hot gas in at the BOTTOM nozzle.
  // The march used to run steam end to feed end regardless, so it cooled the
  // gas from the end it leaves by.
  const state = runChecked(rig({
    gasTop: GAS_SINK, gasBottom: HOT_GAS,
    waterBottom: FEED, waterTop: STEAM_SINK,
    tube: BOILING_TUBE,
  }), 25, 'gas reversed');
  note('gas reversed', state);
  assert(flowFrom(state, 'gas-bottom', SHELL) > 2, 'gas flows in at the bottom');
  assert(flowFrom(state, 'gas-top', SHELL) < -2, 'and out at the top');
  const q = gasDuties(state);
  const n = q.length;
  assert(mean(q.slice(0, 5)) > 0 && mean(q.slice(0, 5)) > mean(q.slice(n - 5)),
    `the gas gives up most where it enters, at the feed end: ${(mean(q.slice(0, 5)) / 1e3).toFixed(0)} kW/zone ` +
    `there against ${(mean(q.slice(n - 5)) / 1e3).toFixed(0)} at the steam end`);
  const shell = state.flowNodes.get(SHELL)!;
  const TLeaving = shellDrawTemperature(shell, HX_HEIGHT - 1);
  // Gas and water run the same way here, so past the first few zones the gas
  // has come down to the tubes and rides up with them: it can leave a little
  // warmer than the shell's mean, but nowhere near as hot as it arrived.
  const TArr = otsgGasInletTemp(state, shell);
  assert(TLeaving < TArr - 50 && shell.fluid.temperature < TArr - 50,
    `the gas leaves by the TOP nozzle far colder than it arrived, and so is the shell it filled: ` +
    `${C(TLeaving)} C out, shell ${C(shell.fluid.temperature)} C, arriving ${C(TArr)} C`);
});

test('Steam driven backwards: it is cooled from the steam end down', () => {
  // A header of hot, high-pressure steam on the top nozzle, the feed end open
  // to a low-pressure tank, no gas flow. Steam enters at the top hotter than
  // the metal and runs DOWN the tube. The steam pass used to see no stream at
  // all here (its transit was "what leaves by the top"), so the tube metal
  // was heated evenly by standing steam instead of hardest where the steam
  // comes in.
  const sim = rig({
    gasTop: STILL_GAS, gasBottom: STILL_GAS,
    waterBottom: { T: 400, P: 15e5, phase: 'liquid' },
    waterTop: { T: 800, P: 100e5, phase: 'vapor' },
    tube: { T: 620, P: 40e5, phase: 'vapor', quality: 1 },
    bottomLine: 0.002, topLine: 0.002,
  });
  let checked = false;
  const state = runChecked(sim, 12, 'steam reversed', s => {
    // Read it early, while the metal is still near its starting temperature
    // everywhere and the only thing that differs along the tube is the steam
    if (checked || s.time < 2) return;
    checked = true;
    note('steam reversed, t=2', s);
    assert(flowFrom(s, 'water-top', TUBE) > 0.5, 'steam flows IN at the top');
    assert(flowFrom(s, 'water-bottom', TUBE) < -0.2, 'and the tube empties out of the bottom');
    const { ev, d } = waterDuties(s);
    assert(ev.sections[2].lengthFrac > 0.5, `the tube is mostly steam (${(100 * ev.sections[2].lengthFrac).toFixed(0)}%)`);
    const n = d.zoneQ3.length;
    const top = mean(d.zoneQ3.slice(n - 4)), low = mean(d.zoneQ3.slice(n - 16, n - 12));
    assert(top < 0, `steam arriving hotter than the metal heats it: ${(top / 1e3).toFixed(1)} kW/zone at the steam end`);
    assert(top < 2 * low,
      `hardest where it arrives: ${(top / 1e3).toFixed(1)} kW/zone at the steam end against ${(low / 1e3).toFixed(1)} a third of the way down`);
    assert(ev.TSteamOut > ev.sections[2].T + 20,
      `the steam nozzle reads the steam arriving (${C(ev.TSteamOut)} C), hotter than the section's mean (${C(ev.sections[2].T)} C)`);
  });
  note('steam reversed', state);
  assert(checked, 'the run reached its early check');
  const zT = zoneTemps(state);
  assert(zT[zT.length - 1] > zT[Math.floor(zT.length / 2)] + 5,
    `the steam end's metal has warmed most: ${C(zT[zT.length - 1])} C against ${C(zT[Math.floor(zT.length / 2)])} C mid-tube`);
});

test('Cold water backing in at the top quenches the steam; it is not feed', () => {
  // A steaming tube whose top nozzle starts taking cold water (a flooded
  // steam line draining back) with its feed end open to a lower pressure.
  // That water lands in the steam and boiling sections and condenses them. It
  // used to be booked straight into the economizer - teleported to the bottom
  // of the tube - at the feed end's enthalpy rather than its own.
  const sim = rig({
    gasTop: STILL_GAS, gasBottom: STILL_GAS,
    waterBottom: { T: 400, P: 15e5, phase: 'liquid' },
    waterTop: { T: 330, P: 100e5, phase: 'liquid' },
    tube: { T: 543, P: 55e5, phase: 'two-phase', quality: 0.6 },
    bottomLine: 0.0012, topLine: 0.0012,
  });
  let checked = false;
  let steamAtCheck = NaN;
  const metalAtStart = mean(zoneTemps(sim.state));
  const state = runChecked(sim, 20, 'water in at the top', s => {
    if (checked || s.time < 1) return;
    checked = true;
    note('water in at the top, t=1', s);
    const { ev, flows } = evaluateOtsgSections(s, TUBE, tubeNode(s), { exact: true });
    steamAtCheck = ev.sections[2].lengthFrac;
    const wTop = flowFrom(s, 'water-top', TUBE);
    assert(wTop > 0.5, `cold water flows in at the top (${wTop.toFixed(2)} kg/s)`);
    assert(ev.sections[0].lengthFrac < 0.9, 'the tube is not yet solid water');
    assert(flows.WFeed < 0.2 * wTop,
      `water entering above the economizer is not booked to it: ${flows.WFeed.toFixed(2)} of ${wTop.toFixed(2)} kg/s`);
  });
  note('water in at the top', state);
  assert(checked, 'the run reached its early check');
  // The tube itself stays at saturation while there is hot metal to boil the
  // water on - what the cold water costs shows up as steam condensed and
  // metal cooled.
  const { ev } = evaluateOtsgSections(state, TUBE, tubeNode(state), { exact: true });
  // A RELATIVE shrink, not a fixed 20 points of tube length: the cold water
  // condenses an amount of steam set by its own flow and subcooling, so what
  // fraction of the tube that clears depends on how much tube there is. The
  // fixed margin read 16 points once the tube's volume was corrected to
  // match the length its heat area always used.
  assert(ev.sections[2].lengthFrac < steamAtCheck * 0.85,
    `the water has condensed steam: ${(100 * ev.sections[2].lengthFrac).toFixed(0)}% of the tube is steam,` +
    `from ${(100 * steamAtCheck).toFixed(0)}%`);
  const metalNow = mean(zoneTemps(state));
  assert(metalNow < metalAtStart - 8,
    `and cooled the metal: ${C(metalNow)} C mean from ${C(metalAtStart)} C`);
});

test('Steam over cold tubes condenses on them', () => {
  // A header of steam on the top nozzle of a tube whose metal starts 170 K
  // below the steam's saturation. A wet wall takes heat across a condensate
  // film whose face is at saturation: the steam stream is cooled to
  // saturation and no further, and the metal is heated by the condensing
  // duty. (Cold metal under steam used to take only the dry steam film,
  // against a stream marched below its own dew point.)
  const sim = rig({
    gasTop: { T: 380, bar: 60 }, gasBottom: { T: 380, bar: 60 },
    waterBottom: { T: 380, P: 15e5, phase: 'liquid' },
    waterTop: { T: 600, P: 60e5, phase: 'vapor' },
    tube: { T: 620, P: 40e5, phase: 'vapor', quality: 1 },
    shell: { T: 380, bar: 60 },
    bottomLine: 0.0003, topLine: 0.002,
  });
  for (const z of otsgMetalZones(sim.state, tubeNode(sim.state))) z.temperature = 380;
  const metalAtStart = mean(zoneTemps(sim.state));
  {
    // The first instant: a tube of steam, every zone of its metal cold.
    note('condensing, t=0', sim.state);
    const { ev, d, hWet } = waterDuties(sim.state);
    const area = tubeNode(sim.state).otsg!.heatArea;
    assert(ev.sections[2].lengthFrac > 0.99, `the tube starts as steam (${(100 * ev.sections[2].lengthFrac).toFixed(0)}%)`);
    // The wet-wall film at this zone's own sub-saturation difference: Nusselt
    // film condensation plus the two-phase convective term (otsgBoilingFilm),
    // where this used to be the flat H_TUBE_BOILING.
    const film = hWet(380 - ev.sat.T) * area * (380 - ev.sat.T);
    assert(Math.abs(d.Q2 - film) < 1e-6 * Math.abs(film),
      `the cold metal takes the condensing film's duty against saturation: ${(d.Q2 / 1e6).toFixed(0)} MW ` +
      `for ${(film / 1e6).toFixed(0)} MW across the film`);
    // The steam's own sensible give-up is a minor share of the condensing
    // duty. It used to be bounded at 5%, against a flat 25 kW/m2-K condensing
    // film; Nusselt film condensation is about six times smaller than that, so
    // the same physics now puts the share near 20% - the numerator has not
    // moved, the denominator has.
    assert(d.Q3 <= 0 && d.Q3 > 0.3 * d.Q2,
      `and the steam itself gives up only its superheat (${(d.Q3 / 1e6).toFixed(0)} MW, ` +
      `${(100 * d.Q3 / d.Q2).toFixed(0)}% of the ${(d.Q2 / 1e6).toFixed(0)} MW condensing)`);
    assert(ev.TSteamOut >= ev.sat.T - 1e-6 && ev.sections[2].T >= ev.sat.T - 1e-6,
      `the steam is not cooled below its own saturation: outlet ${C(ev.TSteamOut)} C, ` +
      `section ${C(ev.sections[2].T)} C, T_sat ${C(ev.sat.T)} C`);
  }
  let checked = false;
  const state = runChecked(sim, 15, 'condensing', s => {
    // A second on: the tube has collapsed onto its metal's temperature - it
    // cannot hold a pressure whose saturation is above 2800 m2 of cold steel.
    if (checked || s.time < 1) return;
    checked = true;
    note('condensing, t=1', s);
    const { ev } = waterDuties(s);
    assert(flowFrom(s, 'water-top', TUBE) > 0.5,
      `steam is drawn in at the top (${flowFrom(s, 'water-top', TUBE).toFixed(2)} kg/s)`);
    const TMetal = mean(zoneTemps(s));
    assert(Math.abs(ev.sat.T - TMetal) < 15,
      `the tube's saturation has fallen to its metal: T_sat ${C(ev.sat.T)} C, metal ${C(TMetal)} C`);
  });
  note('condensing', state);
  assert(checked, 'the run reached its early check');
  const metalNow = mean(zoneTemps(state));
  assert(metalNow > metalAtStart + 5,
    `the condensing steam has heated the metal: ${C(metalNow)} C mean from ${C(metalAtStart)} C`);
  const { ev } = evaluateOtsgSections(state, TUBE, tubeNode(state), { exact: true });
  assert(ev.sections[0].mass + ev.sections[1].mass > 1,
    `and left its condensate in the tube (${(ev.sections[0].mass + ev.sections[1].mass).toFixed(1)} kg of water below the steam)`);
});

test('Tube side hotter than the gas: the water heats the gas', () => {
  // Cold helium over a bundle carrying hot pressurized water. Every wall
  // exchange has to run backwards, and the gas has to be marched in at ITS
  // temperature - it used to be marched in at the hottest thing in sight,
  // the shell's own bulk.
  // The tube starts as 7.3 t of water 105 K hotter than its metal, which is
  // the case that decides how much conductance the duty model may refer to the
  // section's own state rather than to its stream: at the full film that is
  // -1.2 GW and the tube's pressure collapses inside a step (see the header of
  // otsgWaterSideDuties). At the still-tube conductance it is -41 MW and the
  // bundle equilibrates over a couple of minutes, which is what this runs.
  const state = runChecked(rig({
    gasTop: { T: 350, bar: 70 }, gasBottom: { T: 350, bar: 50 },
    waterBottom: { T: 560, P: 130e5, phase: 'liquid' },
    waterTop: { T: 580, P: 80e5, phase: 'vapor' },
    tube: { T: 560, P: 100e5, phase: 'liquid' },
    shell: { T: 350, bar: 60 },
    bottomLine: 0.002, topLine: 0.002,
  }), 25, 'hot secondary');
  note('hot secondary', state);
  const shell = state.flowNodes.get(SHELL)!;
  const TArr = otsgGasInletTemp(state, shell);
  assert(flowFrom(state, 'gas-top', SHELL) > 2, 'gas flows in at the top');
  assert(TArr < 400, `the gas arrives cold (${C(TArr)} C)`);
  assert(shell.fluid.temperature > TArr + 50,
    `and leaves heated: shell ${C(shell.fluid.temperature)} C against ${C(TArr)} C arriving`);
  const q = gasDuties(state);
  assert(q.every(x => x <= 1e-6), `every zone's metal heats the gas (most positive ${(Math.max(...q) / 1e3).toFixed(2)} kW)`);
  const { d } = waterDuties(state);
  assert(d.Q1 + d.Q2 + d.Q3 < 0, `and the water heats the metal (${((d.Q1 + d.Q2 + d.Q3) / 1e6).toFixed(2)} MW into the water)`);
  const zT = zoneTemps(state);
  const TWater = tubeNode(state).fluid.temperature;
  assert(Math.min(...zT) > TArr - 1 && Math.max(...zT) < Math.max(TWater, 560) + 5,
    `the metal sits between its two fluids: ${C(Math.min(...zT))}..${C(Math.max(...zT))} C, gas arriving ${C(TArr)} C, water ${C(TWater)} C`);
});

test('Nothing driving any flow: the bundle settles and sits there', () => {
  // Every tank at the tube's own pressure and phase, the gas tanks at the
  // shell's: the water side starts AT equilibrium, so nothing on it should
  // move at all. The model has to be content with no stream on either side.
  //
  // The tube used to start two-phase at quality 0.05 against vapour tanks,
  // so its dense liquid drained to the lower tank before anything settled -
  // and the size of that drain scales with tube volume, which made this test
  // measure the rig's inventory rather than the thing it is about. The
  // gas-side transient the later assertions check (gas 620 K over ~580 K
  // metal, cooling and contracting) is untouched by that, and is what makes
  // this case interesting.
  const still: Water = { T: 543, P: 55e5, phase: 'vapor' };
  const state = runChecked(rig({
    gasTop: STILL_GAS, gasBottom: STILL_GAS,
    waterBottom: still, waterTop: still,
    tube: { T: 543, P: 55e5, phase: 'vapor' },
    shell: STILL_GAS,
    // the helical tubes hold ~1.5 t of water: a drain line sized to it
    bottomLine: 0.0024,
  }), 60, 'stagnant');
  note('stagnant', state);
  assert(tubeNode(state).fluid.mass > 0, 'the tube still holds something');
  assert(Math.abs(flowFrom(state, 'water-bottom', TUBE)) < 2 && Math.abs(flowFrom(state, 'water-top', TUBE)) < 2,
    `and its lines have all but stopped: bottom ${flowFrom(state, 'water-bottom', TUBE).toFixed(2)}, ` +
    `top ${flowFrom(state, 'water-top', TUBE).toFixed(2)} kg/s`);
  // The gas the shell holds exchanges with the tubes though nothing drives it
  // through: it started 77 K hotter than the metal, cools toward it, and
  // contracts - so a trickle comes in from BOTH tanks to make up the volume.
  const shell = state.flowNodes.get(SHELL)!;
  const inTop = flowFrom(state, 'gas-top', SHELL), inBottom = flowFrom(state, 'gas-bottom', SHELL);
  assert(Math.abs(inTop) < 2 && Math.abs(inBottom) < 2,
    `the gas is all but still (${inTop.toFixed(2)} and ${inBottom.toFixed(2)} kg/s in)`);
  const zT = zoneTemps(state);
  const TMetal = zT.reduce((a, b) => a + b, 0) / zT.length;
  assert(shell.fluid.temperature < STILL_GAS.T - 20 && shell.fluid.temperature > TMetal - 1,
    `and the gas the shell holds has cooled toward its tubes: ${C(shell.fluid.temperature)} C from ` +
    `${C(STILL_GAS.T)} C, metal mean ${C(TMetal)} C`);
  assert(inTop > -0.05 && inBottom > -0.05,
    `drawing gas in at both ends as it contracts (${inTop.toFixed(2)} and ${inBottom.toFixed(2)} kg/s)`);
});

report('OTSG Flow-Direction Suite');
