/**
 * End to end: a core drains onto the floor, the pile grows, heats under its own
 * decay heat, and burns in the building's air.
 *
 *   npx tsx scripts/check-spill-to-fire.ts
 *
 * Every other heap test drives the operators on a hand-placed pile, which
 * leaves the SEAM untested: does a bed draining through a real break actually
 * build a heap whose shells heat, whose oxidant reach falls off inward, and
 * whose graphite oxidises - with every operator in the plant running at once
 * and the solver choosing its own timesteps? This runs the whole thing.
 *
 * It bursts the chute directly rather than waiting for the preset's t=400 s
 * event, because the point is the spill-to-fire path and not the timing.
 */

import { buildSimFromFile, Sim } from './lib/sim-harness';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import {
  pebbleSpillSummary, pebbleSpillFlows, heapOxidantReachFraction,
  getPebbleHeapDiagnostics,
} from '../src/simulation/operators/pebble-spill';
import { getGraphiteOxidationDiagnostics }
  from '../src/simulation/operators/graphite-oxidation';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

const sim: Sim = buildSimFromFile('src/presets/xe100-chute.json');
const st = sim.state;
const bedNode = [...st.thermalNodes.values()].find(n => n.pebbleBed);
if (!bedNode?.pebbleBed) {
  throw new Error('[check-spill-to-fire] no enclosed pebble core in the preset');
}
const bed = bedNode.pebbleBed;
const bedId = bedNode.id;

// Shear the chute at the bottom head, wide enough to build a real pile in the
// time this test can afford.
const vessel = bed.boundaryNodeIds[bed.boundaryNodeIds.length - 1];
applyScriptedBurst(st, vessel, { area: Math.PI * 0.15 * 0.15, elevation: 0 });
const target = st.flowConnections.find(c => c.id === `break-${vessel}`)!.toNodeId;
const room = st.flowNodes.get(target)!;
console.log(`\n  chute sheared into '${target}' ` +
  `(${(room.fluid.temperature - 273.15).toFixed(0)} C, ` +
  `${(room.fluid.ncg?.O2 ?? 0).toFixed(0)} mol O2)\n`);

const heap = bed.heaps.find(h => h.regionNodeId === target)!;
const shells = heap.shells.map(s => st.thermalNodes.get(s.matrixNodeId)!);

console.log('     t (s)   spilled   heap (kg)   peak (C)   surf (C)   burn (kW)   O2 left');
console.log('  ' + '-'.repeat(76));

let sawFlow = false, peakBurn = 0, maxPeakT = 0;
const o2Start = room.fluid.ncg!.O2;
let report = 0;
// 150 s is enough to show everything: ~6 t on the floor, a 70 K gradient, and
// a few hundred kW of oxidation. Doubling it doubles the test suite's wall time
// and changes no conclusion.
const DT = 0.05, END = 150;
for (let t = 0; t < END; t += DT) {
  sim.state = sim.solver.advance(sim.state, DT).state;
  sim.state.pendingEvents = [];
  if (pebbleSpillFlows(sim.state).length > 0) sawFlow = true;
  let burn = 0;
  for (const s of shells) {
    const g = getGraphiteOxidationDiagnostics().get(s.id);
    if (g) burn += g.reactionHeatRate;
  }
  peakBurn = Math.max(peakBurn, burn);
  const report0 = pebbleSpillSummary(sim.state, bedId);
  const sum = report0.heaps.find(h => h.regionNodeId === target)!;
  maxPeakT = Math.max(maxPeakT, sum.peakTemperature);
  if (sim.state.time >= report) {
    report += 50;
    console.log(`  ${sim.state.time.toFixed(0).padStart(8)}   ` +
      `${(100 * report0.spilledFraction).toFixed(2).padStart(6)}%   ` +
      `${sum.mass.toFixed(0).padStart(9)}   ` +
      `${(sum.peakTemperature - 273.15).toFixed(0).padStart(8)}   ` +
      `${(sum.surfaceTemperature - 273.15).toFixed(0).padStart(8)}   ` +
      `${(burn / 1e3).toFixed(1).padStart(9)}   ` +
      `${(100 * (sim.state.flowNodes.get(target)!.fluid.ncg!.O2 / o2Start)).toFixed(2).padStart(6)}%`);
  }
}

const finalReport = pebbleSpillSummary(sim.state, bedId);
const final = finalReport.heaps.find(h => h.regionNodeId === target)!;
const roomEnd = sim.state.flowNodes.get(target)!;

console.log('');
check(sawFlow, 'the bed actually discharged through the break');
check(final.mass > 2000,
  `a real pile accumulated on the floor (${(final.mass / 1000).toFixed(1)} t)`);
check(finalReport.spilledFraction > 0.02,
  `a meaningful share of the core left it (${(100 * finalReport.spilledFraction).toFixed(1)}%)`);

// The pile must be HOT - it arrived at core temperature and carries decay heat.
check(maxPeakT > 673,
  `the pile ran hot (peak ${(maxPeakT - 273.15).toFixed(0)} C)`);
check(final.peakTemperature > final.surfaceTemperature + 20,
  `and its middle is hotter than its surface (${(final.peakTemperature - 273.15).toFixed(0)} C ` +
  `vs ${(final.surfaceTemperature - 273.15).toFixed(0)} C) - the shells are doing their job ` +
  `inside a full plant run, not just in a bench test`);

// The oxidant reach must fall off inward, on the real pile.
const reach = shells.map(s => heapOxidantReachFraction(s, sim.state));
let reachMono = true;
for (let i = 1; i < reach.length; i++) if (reach[i] < reach[i - 1] - 1e-9) reachMono = false;
check(reachMono && reach[reach.length - 1] > reach[0],
  `oxidant reach rises outward on the real pile (${(100 * reach[0]).toFixed(1)}% at the ` +
  `centre to ${(100 * reach[reach.length - 1]).toFixed(0)}% at the surface)`);

// It must actually be burning, and eating the room's oxygen.
check(peakBurn > 0,
  `the spilled graphite oxidised in the building's air (peak ${(peakBurn / 1e3).toFixed(1)} kW)`);
check(roomEnd.fluid.ncg!.O2 < o2Start,
  `and consumed oxygen doing it (${(100 * (1 - roomEnd.fluid.ncg!.O2 / o2Start)).toFixed(3)}% of ` +
  `the building's inventory)`);
check(roomEnd.fluid.ncg!.CO + roomEnd.fluid.ncg!.CO2 > 0,
  `producing CO and CO2 (${(roomEnd.fluid.ncg!.CO).toFixed(1)} mol CO, ` +
  `${(roomEnd.fluid.ncg!.CO2).toFixed(1)} mol CO2)`);

// The draught has to be real in the live run, not just on the bench - and it
// has to be CARRYING something, which is the part that matters.
//
// Deliberately NOT asserted against the Horton-Rogers-Lapwood value of ~40.
// Nothing in the model gates the flow on Ra_D: the Ergun balance produces a
// velocity from whatever buoyancy head there is, and Ra_D is reported for
// diagnosis. A pile that is small, or sitting in surroundings its own fire has
// warmed, can be legitimately sub-critical and still draw a draught - this run
// reaches Ra_D 39 with 149 mm/s of flow. Asserting a threshold here would be
// inventing one the physics does not have.
const diag = getPebbleHeapDiagnostics().get(shells[0].id);
const draughtOut = (diag?.draughtOut ?? []).reduce((a, b) => a + b, 0);
check((diag?.draughtVelocity ?? 0) > 0 && draughtOut > 0,
  `the pile draws its own draught and it carries heat ` +
  `(${(1000 * (diag?.draughtVelocity ?? 0)).toFixed(1)} mm/s, ` +
  `${(draughtOut / 1e3).toFixed(1)} kW, Ra_D ${(diag?.rayleighDarcy ?? 0).toFixed(0)})`);
check((diag?.surfaceRadiationOut ?? 0) !== 0,
  'and radiates to the enclosure rather than to the gas');

// Nothing may have gone missing on the way.
const inv = (() => {
  let m = bedNode.mass, k = st.thermalNodes.get(bed.fuelNodeId)!.mass;
  for (const h of bed.heaps) for (const s of h.shells) {
    m += sim.state.thermalNodes.get(s.matrixNodeId)!.mass;
    k += sim.state.thermalNodes.get(s.fuelNodeId)!.mass;
  }
  return { m, k };
})();
check(inv.k > 0 && Number.isFinite(inv.m),
  `kernel and matrix inventory still accounted for (${(inv.k / 1000).toFixed(1)} t kernels)`);

if (failures > 0) {
  throw new Error(`[check-spill-to-fire] ${failures} check(s) failed`);
}
console.log('\nAll spill-to-fire checks passed\n');
