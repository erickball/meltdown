/**
 * Can a moisture separator reheater be built out of the components that
 * already exist?
 *
 *   npx tsx scripts/check-moisture-separator.ts
 *
 * The question this answers, asked when the Baumann wetness loss went in
 * (turbine-efficiency.ts): a real PWR or BWR puts an MSR in the crossover
 * between its HP and LP turbines, because that is what keeps LP efficiency
 * up and LP blade erosion manageable. Does this sandbox need a new
 * component for it?
 *
 * The claim under test is that it does not, and that the pattern is:
 *
 *   HP turbine exhaust -> VERTICAL TANK -> reheater SHELL -> LP turbine
 *                              |                 ^
 *                         bottom drain      live steam on the tubes
 *
 * with NO separator logic anywhere. The separation is supposed to fall out
 * of the stratification the flow model already does: a two-phase node with
 * vertical extent separates (phase-profile.ts), and a draw is priced by
 * the ZONE at the opening's elevation (drawCompositionAt / zoneWaterShare in
 * operators/connection-hydraulics.ts), so a port at the top of the drum
 * takes vapour and a port at the bottom takes water, for the same reason a
 * pressurizer's surge line takes water and its relief takes steam.
 *
 * Three rigs, each a two-loop PWR secondary cut in half at a 10 bar
 * crossover, differing only in what is between the two machines:
 *
 *   PLAIN      HP exhaust straight into the LP inlet
 *   SEPARATOR  HP exhaust -> drum (top outlet to LP, bottom drain) -> LP
 *   MSR        the same drum, then a reheater shell on the way to the LP,
 *              with main steam through its tubes
 *
 * What is pinned is the ORDERING, not any particular number: the drum must
 * hand the LP drier steam than the HP gave it, the reheater must hand it
 * drier steam still, and the LP's own mean stage wetness - the thing the
 * Baumann rule charges for - must fall in that order.
 */

import * as fs from 'fs';
import { buildSimFromPlantJson, run } from './lib/sim-harness';
import { expandTurbines, connectionDrawEnthalpy } from '../src/simulation/operators/rate-operators';
import { stateAtPh, expandStageAt, stateWetness } from '../src/simulation/turbine-expansion';
import { TURBINE_ISENTROPIC_EFFICIENCY, bladeSpeed } from '../src/simulation/turbine-efficiency';
import { saturationTemperature } from '../src/simulation/water-properties';
import type { SimulationState } from '../src/simulation/types';

let failures = 0;
function check(ok: boolean, what: string): void {
  if (ok) console.log(`  ok   ${what}`);
  else { console.log(`  FAIL ${what}`); failures++; }
}

const BASE = JSON.parse(fs.readFileSync('scripts/test-plants/two-loop-pwr.json', 'utf-8'));

/** Crossover design pressure: where the HP machine gives up and the LP takes over. */
const CROSSOVER_BAR = 10;

type Rig = 'plain' | 'separator' | 'msr';

/**
 * The two-loop PWR with its single turbine split into an HP and an LP
 * machine at the crossover, and `rig` worth of plant between them.
 */
function buildRig(rig: Rig) {
  const d = JSON.parse(JSON.stringify(BASE));
  const comps = new Map<string, any>(d.components);
  const conns: any[] = d.connections;

  // --- The HP machine: the existing turbine, now exhausting at 10 bar
  const hp = comps.get('turbine-1');
  hp.label = 'HP Turbine';
  hp.ratedPower = 220e6;
  hp.designInletPressure = 60e5;
  // A casing holds what its last row exhausts (inletFluid seeds it, whatever its name says)
  hp.inletFluid = { temperature: 453, pressure: CROSSOVER_BAR * 1e5, phase: 'vapor', quality: 1, flowRate: 0 };
  hp.outletFluid = { temperature: 453, pressure: CROSSOVER_BAR * 1e5, phase: 'two-phase', quality: 0.88, flowRate: 0 };

  // --- The LP machine: a second turbine-generator on the crossover
  const lp = JSON.parse(JSON.stringify(hp));
  lp.id = 'turbine-2';
  lp.label = 'LP Turbine';
  lp.position = { x: 82, y: 85 };
  lp.ratedPower = 440e6;
  lp.designInletPressure = CROSSOVER_BAR * 1e5;
  lp.inletFluid = { temperature: 319, pressure: 10000, phase: 'vapor', quality: 1, flowRate: 0 };
  lp.outletFluid = { temperature: 306, pressure: 5000, phase: 'two-phase', quality: 0.9, flowRate: 0 };
  lp.ports = [
    { id: 'inlet', position: { x: -7.5, y: 0 }, direction: 'in' },
    { id: 'outlet', position: { x: 7.5, y: 0 }, direction: 'out' },
  ];
  delete lp.designStageDrops;
  comps.set('turbine-2', lp);

  // --- The LP exhausts to the condenser; the HP no longer does
  for (const c of conns) {
    if (c.fromComponentId === 'turbine-1' && c.toComponentId === 'condenser-1') {
      c.fromComponentId = 'turbine-2';
    }
  }

  // --- What sits in the crossover
  if (rig === 'plain') {
    conns.push({
      fromComponentId: 'turbine-1', fromPortId: 'outlet',
      toComponentId: 'turbine-2', toPortId: 'inlet',
      fromElevation: 0, toElevation: 0, flowArea: 0.6, length: 10,
    });
  } else {
    // The moisture separator: a plain vertical tank, 6 m across and 8 m
    // tall. The width is what makes it work: the steam goes up it at about
    // 2 m/s and drops fall at 3. (4 m across, at 4 m/s, it lifts some of
    // them and the LP gets 2% wet steam.) Seeded with a shallow pool so it has a liquid zone to drain
    // from and a vapour space to draw from. NOTHING about it says
    // "separator" - the stratification does the work.
    comps.set('msr-drum', {
      id: 'msr-drum', type: 'tank', label: 'Moisture Separator',
      position: { x: 78, y: 88 }, rotation: 0, elevation: 2,
      width: 6, height: 8, wallThickness: 0.03, fillLevel: 0.15,
      pressureRating: 25,
      ports: [
        { id: 'msr-drum-top', position: { x: 0, y: -4 }, direction: 'both' },
        { id: 'msr-drum-bottom', position: { x: 0, y: 4 }, direction: 'both' },
        { id: 'msr-drum-inlet', position: { x: -2, y: 0 }, direction: 'both' },
      ],
      fluid: { temperature: 453, pressure: CROSSOVER_BAR * 1e5, phase: 'two-phase', quality: 0.5, flowRate: 0 },
      nqa1: false,
    });
    // HP exhaust into the drum, at mid height
    conns.push({
      fromComponentId: 'turbine-1', fromPortId: 'outlet',
      toComponentId: 'msr-drum', toPortId: 'msr-drum-inlet',
      fromElevation: 0, toElevation: 4, flowArea: 0.6, length: 8,
    });
    // The drain: bottom of the drum to the condenser, which is where a real
    // separator's drains go (through a heater, but that is the same thing)
    conns.push({
      fromComponentId: 'msr-drum', fromPortId: 'msr-drum-bottom',
      toComponentId: 'condenser-1', toPortId: 'condenser-1-inlet',
      fromElevation: 0.05, toElevation: 5, flowArea: 0.02, length: 12,
    });

    if (rig === 'separator') {
      // Top of the drum straight to the LP
      conns.push({
        fromComponentId: 'msr-drum', fromPortId: 'msr-drum-top',
        toComponentId: 'turbine-2', toPortId: 'inlet',
        fromElevation: 7.9, toElevation: 0, flowArea: 0.6, length: 8,
      });
    } else {
      // The reheater: a plain heat exchanger with the crossover steam on
      // its shell and main steam on its tubes
      comps.set('reheater', {
        id: 'reheater', type: 'heatExchanger', label: 'Reheater',
        position: { x: 80, y: 90 }, rotation: 0, elevation: 2,
        width: 3, height: 6, hxType: 'straight', tubeCount: 1800,
        pressureRating: 25, tubePressureRating: 100, shellPressureRating: 25,
        plenumLength: 0.5, tubeOD: 0.019,
        ports: [
          { id: 'reheater-tube-1', position: { x: -0.5, y: 3 }, direction: 'both' },
          { id: 'reheater-tube-2', position: { x: 0.5, y: 3 }, direction: 'both' },
          { id: 'reheater-shell-1', position: { x: -1.5, y: -3 }, direction: 'both' },
          { id: 'reheater-shell-2', position: { x: 1.5, y: 0 }, direction: 'both' },
        ],
        primaryFluid: { temperature: 549, pressure: 60e5, phase: 'vapor', quality: 1, flowRate: 0 },
        secondaryFluid: { temperature: 453, pressure: CROSSOVER_BAR * 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
        nqa1: false,
      });
      // Crossover: drum top -> reheater shell -> LP inlet
      conns.push({
        fromComponentId: 'msr-drum', fromPortId: 'msr-drum-top',
        toComponentId: 'reheater', toPortId: 'reheater-shell-2',
        fromElevation: 7.9, toElevation: 3, flowArea: 0.6, length: 6,
      });
      conns.push({
        fromComponentId: 'reheater', fromPortId: 'reheater-shell-1',
        toComponentId: 'turbine-2', toPortId: 'inlet',
        fromElevation: 5.5, toElevation: 0, flowArea: 0.6, length: 6,
      });
      // Live steam through the tubes, condensate back to the condenser: tapped
      // where the first steam generator's own steam line leaves it
      const main = conns.find(c => c.toComponentId === 'turbine-1');
      if (!main) throw new Error('the two-loop plant has no steam line to turbine-1');
      const steamLine = {
        fromComponentId: main.fromComponentId, fromPortId: main.fromPortId, fromElevation: main.fromElevation,
      };
      conns.push({
        ...steamLine,
        toComponentId: 'reheater', toPortId: 'reheater-tube-1',
        toElevation: 5, flowArea: 0.02, length: 30,
      });
      conns.push({
        fromComponentId: 'reheater', fromPortId: 'reheater-tube-2',
        toComponentId: 'condenser-1', toPortId: 'condenser-1-inlet',
        fromElevation: 0.5, toElevation: 5, flowArea: 0.01, length: 20,
      });
    }
  }

  d.components = [...comps.entries()];
  return buildSimFromPlantJson(d);
}

/** What the LP machine is being fed, and what it does with it. */
function lpInlet(state: SimulationState) {
  let flow = 0, hNum = 0, P = 0;
  for (const conn of state.flowConnections) {
    if (conn.toNodeId !== 'turbine-2' || !(conn.massFlowRate > 0)) continue;
    const donor = state.flowNodes.get(conn.fromNodeId);
    if (!donor) continue;
    flow += conn.massFlowRate;
    hNum += conn.massFlowRate * connectionDrawEnthalpy(donor, conn);
    P = Math.max(P, donor.fluid.pressure);
  }
  if (!(flow > 0) || !(P > 0)) return undefined;
  const s = stateAtPh(P, hNum / flow);
  // Superheat is the other half of what an MSR delivers: once the water is
  // out, the reheater's job is to push the steam clear of the saturation
  // line so the LP end re-enters the dome later in its expansion.
  return { flow, state: s, wetness: stateWetness(s), superheat: s.T - saturationTemperature(P) };
}

const summary: Array<{ rig: Rig; inletWetness: number; superheat: number; meanWetness: number;
  eta: number; work: number; power: number; total: number; flow: number }> = [];

for (const rig of ['plain', 'separator', 'msr'] as Rig[]) {
  console.log(`\n=== ${rig.toUpperCase()} ===`);
  const log = console.log;
  console.log = () => {};
  let sim: ReturnType<typeof buildRig>;
  try {
    sim = buildRig(rig);
    // The drum works within a minute; the reheater's metal takes three to warm
    // through and superheat the steam.
    run(sim, rig === 'msr' ? 200 : 80, 0.5);
  } catch (e) {
    console.log = log;
    console.log(`  BUILD/RUN FAILED: ${(e as Error).message}`);
    failures++;
    continue;
  }
  console.log = log;
  const state = sim.state;

  const inlet = lpInlet(state);
  if (!inlet) { console.log('  the LP machine is not being fed - nothing to compare'); failures++; continue; }
  const lpNode = state.flowNodes.get('turbine-2')!;
  // The LP's own stage, re-expanded from what it is actually being fed, so
  // the efficiency and the mean wetness are the ones the plant is paying
  const stage = expandStageAt(inlet.state, lpNode.fluid.pressure, {
    peak: lpNode.isentropicEfficiency ?? TURBINE_ISENTROPIC_EFFICIENCY,
    bladeSpeed: bladeSpeed(lpNode.bladeDiameter!, lpNode.ratedRpm!, 1),
    optimumRatio: lpNode.optimumBladeSpeedRatio!,
  });
  const machines = expandTurbines(state);
  const total = machines.reduce((s, m) => s + m.power, 0);

  console.log(`  LP inlet        ${(inlet.state.P / 1e5).toFixed(2)} bar, ` +
    `${(inlet.state.h / 1e3).toFixed(1)} kJ/kg, ${inlet.state.phase}` +
    (inlet.state.phase === 'two-phase' ? ` x ${inlet.state.quality.toFixed(4)}` : ` T ${inlet.state.T.toFixed(0)} K`) +
    `, ${inlet.flow.toFixed(1)} kg/s`);
  console.log(`  LP inlet wetness ${(100 * inlet.wetness).toFixed(2)}%, superheat ${inlet.superheat.toFixed(1)} K`);
  console.log(`  LP stage         eta ${stage.eta.toFixed(4)} (blade ${stage.bladeSpeedFactor.toFixed(4)}), ` +
    `mean wetness ${(100 * stage.meanWetness).toFixed(2)}%, work ${(stage.work / 1e3).toFixed(1)} kJ/kg, ` +
    `exit x ${stage.outlet.quality.toFixed(4)}`);
  for (const m of machines) console.log(`  ${m.machineId}: ${(m.power / 1e6).toFixed(2)} MW shaft`);
  console.log(`  total shaft      ${(total / 1e6).toFixed(2)} MW`);

  summary.push({ rig, inletWetness: inlet.wetness, superheat: inlet.superheat, meanWetness: stage.meanWetness,
    eta: stage.eta, work: stage.work, power: inlet.flow * stage.work, total, flow: inlet.flow });
}

// ---------------------------------------------------------------------------
console.log('\n=== Verdict ===');
const by = (r: Rig) => summary.find(s => s.rig === r);
const plain = by('plain'), sep = by('separator'), msr = by('msr');
if (!plain || !sep || !msr) {
  console.log('  not all three rigs ran - see above');
  failures++;
} else {
  console.log('   rig          LP inlet wetness   superheat (K)   LP mean wetness   LP eta    LP work (kJ/kg)');
  for (const s of summary) {
    console.log(`  ${s.rig.padEnd(12)} ${(100 * s.inletWetness).toFixed(2).padStart(14)}%  ` +
      `${s.superheat.toFixed(1).padStart(13)}  ${(100 * s.meanWetness).toFixed(2).padStart(14)}%  ` +
      `${s.eta.toFixed(4).padStart(8)}  ${(s.work / 1e3).toFixed(1).padStart(14)}`);
  }
  check(sep.inletWetness < plain.inletWetness,
    `the drum dries the crossover steam on its own: ${(100 * plain.inletWetness).toFixed(2)}% -> ` +
    `${(100 * sep.inletWetness).toFixed(2)}% at the LP inlet, with no separator logic anywhere`);
  // Dry as a drum is dry: a few droplets go over with the steam it lifts off
  // the pool under its outlet (pullThroughVoid), 0.01% here. Real drums are
  // specified at 0.1-0.25%. Zero would be a drum with no carryover at all,
  // which is what this asserted (< 1e-9) while a nozzle was a point.
  check(sep.inletWetness < 1e-3, 'the drum hands the LP dry steam, not merely drier steam');
  check(msr.superheat > sep.superheat + 1,
    `the reheater then pushes it clear of saturation: ${sep.superheat.toFixed(1)} K -> ` +
    `${msr.superheat.toFixed(1)} K of superheat at the LP inlet`);
  check(sep.meanWetness < plain.meanWetness,
    `the LP's mean stage wetness - what Baumann charges for - falls: ` +
    `${(100 * plain.meanWetness).toFixed(2)}% -> ${(100 * sep.meanWetness).toFixed(2)}%`);
  check(msr.meanWetness < sep.meanWetness,
    `and falls again with the reheat: ${(100 * sep.meanWetness).toFixed(2)}% -> ${(100 * msr.meanWetness).toFixed(2)}%`);
  check(sep.eta > plain.eta && msr.eta > sep.eta,
    `so the LP's isentropic efficiency is recovered: ${plain.eta.toFixed(4)} -> ${sep.eta.toFixed(4)} -> ${msr.eta.toFixed(4)}`);
  check(msr.work > plain.work,
    `and the LP gets more work out of every kilogram: ` +
    `${(plain.work / 1e3).toFixed(1)} -> ${(msr.work / 1e3).toFixed(1)} kJ/kg`);
}

if (failures > 0) {
  throw new Error(`[check-moisture-separator] ${failures} check(s) failed - see FAIL lines above`);
}
console.log('\nan MSR needs no new component: a tank separates and a heat exchanger reheats\n');
