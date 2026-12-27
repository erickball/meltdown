/**
 * Pebble spill through the real solver path.
 *
 *   npx tsx scripts/check-pebble-spill.ts [preset]
 *
 * Unit tests cover the Beverloo law and the heap geometry; this checks the
 * plumbing on a full pebble-bed plant (Xe-100):
 *
 *  1. A ~60 mm break under the bed (a nozzle, not a chute) spills nothing:
 *     the orifice is under 1.5 pebble diameters, so the bed jams.
 *  2. A 0.2 m hole in the vessel's bottom head (the chute severed) drains
 *     the bed at the Beverloo rate onto the heap in the room the break opens
 *     into, conserving kernel and matrix mass, and the core reads the fuel
 *     that left as relocated.
 *  3. A wide hole in the core barrel's side, three quarters of the way up
 *     the bed, drains only the pebbles above it: the spill stops near a
 *     quarter of the bed.
 *  4. Air in the hot core: the burn-off is distributed over the bed's layers
 *     (summing exactly to the lumped rate) and concentrated where the gas
 *     comes in.
 *  5. What the spill ANIMATION is handed (pebbleSpillFlows, pebbleHeapStates):
 *     the discharge the view streams is the rate the bed is really draining
 *     at, the cone it draws is the cone the heap's cooling uses, and the bed
 *     surface it draws has fallen by the mass that left.
 */

import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildSimFromFile, Sim } from './lib/sim-harness';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import {
  beverlooMassFlow, heapGeometry, pebbleSpillFlows, pebbleHeapStates,
} from '../src/simulation/operators/pebble-spill';
import {
  pebbleMass, fallingColumnSection, collectPebbleSpill, pebbleRimColor,
} from '../src/render/pebble-spill-fx';
import { drawnPebbleDiameter, pebbleBedShape } from '../src/render/pebble-bed-shape';
import { getFuelColor } from '../src/render/colors';
import { relocatedFuelFraction } from '../src/simulation/operators/corium';
import { pieceFraction } from '../src/simulation/operators/rate-operators';
import { GraphiteOxidationRateOperator } from '../src/simulation/operators/graphite-oxidation';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESET = process.argv[2] ?? path.join(HERE, '..', 'src', 'presets', 'xe100.json');

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failures++;
}

function advance(sim: Sim, secs: number, dt = 0.05) {
  for (let i = 0; i < Math.round(secs / dt); i++) {
    sim.state = sim.solver.advance(sim.state, dt).state;
    sim.state.pendingEvents = [];
  }
}

/**
 * `oxidation: false` strips the graphiteOxidation block off every thermal
 * node, which is what the rate operator keys on - nothing burns.
 *
 * Check 2 asserts that the SPILL moves matrix and kernel mass without
 * creating or destroying any, and graphite oxidation is a real sink on the
 * matrix: pebbles land in a room full of air and start burning at once, so
 * with the chemistry live there is no exact figure to assert against. (It
 * only ever looked conserved because the burn was smaller than the
 * tolerance; a tighter cavity made the room hotter and it stopped being.)
 * Check 4 below is where oxidation is the thing under test.
 */
function build(opts: { oxidation?: boolean } = {}) {
  const sim = buildSimFromFile(PRESET);
  if (opts.oxidation === false) {
    for (const node of sim.state.thermalNodes.values()) delete node.graphiteOxidation;
  }
  const entry = [...sim.state.thermalNodes].find(([, n]) => n.pebbleBed);
  if (!entry) throw new Error(`${PRESET} has no pebble bed`);
  const bedId = entry[0];
  const bed = entry[1].pebbleBed!;
  const coreId = bedId.slice(0, -'-clad'.length);
  return { sim, bedId, bed, coreId };
}

/** kernel and matrix mass over the bed and every heap */
function inventory(sim: Sim, bedId: string) {
  const bedNode = sim.state.thermalNodes.get(bedId)!;
  const bed = bedNode.pebbleBed!;
  let matrix = bedNode.mass;
  let kernels = sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  for (const h of bed.heaps) {
    for (const s of h.shells) matrix += sim.state.thermalNodes.get(s.matrixNodeId)!.mass;
    for (const s of h.shells) kernels += sim.state.thermalNodes.get(s.fuelNodeId)!.mass;
  }
  return { matrix, kernels };
}

console.log(`Pebble spill check on ${path.basename(PRESET)}`);

// --- 1. A nozzle-sized break jams -------------------------------------------
{
  const { sim, bed } = build();
  const vessel = bed.boundaryNodeIds[1];
  // Kernel mass: the matrix also loses carbon to any oxidant in the gas
  const m0 = sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  applyScriptedBurst(sim.state, vessel, { area: Math.PI * 0.03 * 0.03, elevation: 0 });
  advance(sim, 5);
  const m1 = sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  check(m1 === m0, `60 mm break under the bed: kernel mass ${m0.toFixed(3)} -> ${m1.toFixed(3)} kg (jammed)`);
}

// --- 2. Severed chute ---------------------------------------------------------
{
  const { sim, bedId, bed, coreId } = build({ oxidation: false });
  const vessel = bed.boundaryNodeIds[1];
  const inv0 = inventory(sim, bedId);
  const m0 = sim.state.thermalNodes.get(bedId)!.mass + sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  const area = Math.PI * 0.1 * 0.1;
  applyScriptedBurst(sim.state, vessel, { area, elevation: 0 });
  const target = sim.state.flowConnections.find(c => c.id === `break-${vessel}`)!.toNodeId;
  const shellsOf = (regionId: string) =>
    bed.heaps.find(h => h.regionNodeId === regionId)!.shells;
  const shellSum = (regionId: string, pick: 'matrixNodeId' | 'fuelNodeId') =>
    shellsOf(regionId).reduce(
      (a, s) => a + sim.state.thermalNodes.get(s[pick])!.mass, 0);
  const heapKernelSeed = shellSum(target, 'fuelNodeId');
  const kernels0 = sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  const secs = 20;
  advance(sim, secs);
  const m1 = sim.state.thermalNodes.get(bedId)!.mass + sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  const W = (m0 - m1) / secs;
  const W0 = beverlooMassFlow(bed.bulkDensity, 0.2, bed.pebbleDiameter);
  console.log(`  chute severed (0.2 m): ${W.toFixed(2)} kg/s out of the bed, Beverloo ${W0.toFixed(2)} kg/s`);
  check(Math.abs(W / W0 - 1) < 0.02, 'the bed drains at the Beverloo rate');
  const heap = bed.heaps.find(h => h.regionNodeId === target)!;
  // Kernels over the heap's shells. The comment that used to sit here said
  // the heap's matrix starts burning in the room's air at once, which was
  // true and was the reason this check could not close exactly; with the
  // oxidation block stripped above there is nothing burning, so the sum is
  // the whole story.
  const heapKernels = shellSum(target, 'fuelNodeId') - heapKernelSeed;
  const bedKernelsLost = kernels0 - sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  check(Math.abs(heapKernels - bedKernelsLost) < 1e-9 * kernels0,
    `pebbles land on the heap in '${target}' (${heapKernels.toFixed(3)} kg of kernels)`);
  const inv1 = inventory(sim, bedId);
  check(Math.abs(inv1.matrix - inv0.matrix) < 1e-6 * inv0.matrix &&
    Math.abs(inv1.kernels - inv0.kernels) < 1e-6 * inv0.kernels,
    `kernel and matrix mass conserved (matrix ${(inv1.matrix - inv0.matrix).toExponential(2)} kg, ` +
    `kernels ${(inv1.kernels - inv0.kernels).toExponential(2)} kg)`);
  const reloc = relocatedFuelFraction(sim.state, coreId);
  check(reloc > 0 && Math.abs(reloc - (m0 - m1) / m0) < 1e-3,
    `the core reads the spilled fuel as relocated (${(reloc * 100).toFixed(3)}%)`);
  // The hottest shell is the middle of the pile; the lumped heap could not
  // report this at all.
  const heapT = Math.max(...heap.shells.map(
    s => sim.state.thermalNodes.get(s.matrixNodeId)!.temperature));
  const roomT = sim.state.flowNodes.get(target)!.fluid.temperature;
  check(heapT > roomT + 100, `hot pebbles warm their heap (${(heapT - 273.15).toFixed(0)} C ` +
    `in a ${(roomT - 273.15).toFixed(0)} C room)`);
}

// --- 2b. Which hole is the way out ---------------------------------------------
// A chute that is a pipe of its own is the only one: a hole in the vessel under
// the bed lets out gas alone. A core without one still drains through its
// vessel's bottom.
{
  const { sim, bed } = build();
  const [chute] = bed.chuteNodeIds;
  check(chute === 'pipe-chute-1' && bed.boundaryNodeIds.length === 2, `the Xe-100 drains through its chute ('${chute}')`);
  const base = sim.state.flowNodes.get('rv-1')!.elevation;
  applyScriptedBurst(sim.state, 'rv-1', { area: Math.PI * 0.1 * 0.1, elevation: 0 });
  check(base < bed.bedBottomElevation && pebbleSpillFlows(sim.state).length === 0, 'a hole in its vessel under the bed spills no pebbles');
  applyScriptedBurst(sim.state, chute, { fraction: 2, elevation: 0 });
  const [f] = pebbleSpillFlows(sim.state);
  const bore = sim.state.flowNodes.get(chute)!.hydraulicDiameter;
  check(f.orificeDiameter === bore, `a chute cut clean through spills no faster than its ${bore.toFixed(2)} m bore passes`);
  check(f.regionNodeId === 'bui-rx-r1', `into the room its lower end is in ('${f.regionNodeId}'), under the reactor's floor`);

  const plain = buildSimFromFile(path.join(HERE, '..', 'src', 'presets', 'htgr.json'));
  applyScriptedBurst(plain.state, 'rv-1', { area: Math.PI * 0.1 * 0.1, elevation: 0 });
  check(pebbleSpillFlows(plain.state).length === 1, 'a core with no chute pipe drains through a hole in the bottom of its vessel');
}

// --- 3. Side hole in the barrel ----------------------------------------------
{
  const { sim, bedId, bed } = build();
  const barrel = bed.boundaryNodeIds[0];
  const barrelNode = sim.state.flowNodes.get(barrel)!;
  const holeAbs = bed.bedBottomElevation + 0.75 * bed.bedHeight;
  applyScriptedBurst(sim.state, barrel, { area: 0.5, elevation: holeAbs - barrelNode.elevation });
  advance(sim, 40);
  const bedNode = sim.state.thermalNodes.get(bedId)!;
  const spilled = 1 - pieceFraction(bedNode);
  console.log(`  side hole at 75% of bed height: ${(spilled * 100).toFixed(2)}% of the bed spilled`);
  check(spilled > 0.24 && spilled < 0.2501, 'only the pebbles above the hole run out');
}

// --- 4. Burn front --------------------------------------------------------------
// Put air in the hot core and evaluate the oxidation operator once: the layer
// rates must add up to the lumped burn-off rate exactly, and a hot bed must
// burn where the gas comes in, not evenly.
{
  const { sim, bedId } = build();
  const bedNode = sim.state.thermalNodes.get(bedId)!;
  const gox = bedNode.graphiteOxidation!;
  const gas = sim.state.flowNodes.get(gox.associatedGasNode)!;
  const he = gas.fluid.ncg!.He;
  gas.fluid.ncg!.O2 = 0.21 * he;
  gas.fluid.ncg!.N2 = 0.79 * he;
  gas.fluid.ncg!.He = 0;
  const op = new GraphiteOxidationRateOperator();
  const profile = (label: string) => {
    const r = op.computeRates(sim.state).thermalNodes.get(bedId)!;
    const layers = r.dLayerBurnoff!;
    const mean = layers.reduce((a, b) => a + b, 0) / layers.length;
    console.log(`  air in the core at ${(bedNode.temperature - 273.15).toFixed(0)} C, ${label}: burn-off ` +
      `rate by layer (bottom first) ${layers.map(x => (x / mean).toFixed(2)).join(' ')} x mean`);
    check(Math.abs(mean / r.dGraphiteBurnoff! - 1) < 1e-12,
      'layer rates add up to the lumped burn-off rate');
    return layers.map(x => x / mean);
  };
  // Forced flow sweeps the oxidant through the bed: burning spreads out
  const forced = profile('forced flow');
  check(Math.max(...forced) < 3, 'forced flow spreads the burning along the bed');
  // Stagnant (every blower dead, a DLOFC with air ingress): oxygen goes
  // only as deep as it diffuses before it reacts
  for (const c of sim.state.flowConnections) {
    if (c.fromNodeId === gas.id || c.toNodeId === gas.id) c.massFlowRate = 0;
  }
  const stagnant = profile('stagnant');
  check(Math.max(...stagnant) > 3, 'a stagnant hot bed burns where the gas gets in, not evenly');
}

// --- 5. What the drawing is handed -------------------------------------------
// The spill animation draws pebbleSpillFlows and pebbleHeapStates (see
// render/pebble-spill-fx.ts). They must agree with what the operator is
// actually doing to the bed, or the stream on screen drifts out of step with
// the drain.
{
  const { sim, bedId, bed } = build();
  const vessel = bed.boundaryNodeIds[1];
  applyScriptedBurst(sim.state, vessel, { area: Math.PI * 0.1 * 0.1, elevation: 0 });
  const m0 = sim.state.thermalNodes.get(bedId)!.mass + sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  const secs = 20;
  advance(sim, secs);
  const m1 = sim.state.thermalNodes.get(bedId)!.mass + sim.state.thermalNodes.get(bed.fuelNodeId)!.mass;
  const drained = (m0 - m1) / secs;

  const flows = pebbleSpillFlows(sim.state);
  check(flows.length === 1, `one discharge reported to the view (${flows.length})`);
  const f = flows[0];
  check(Math.abs(f.massFlow / drained - 1) < 0.02,
    `the view's discharge is the bed's drain rate (${f.massFlow.toFixed(2)} vs ${drained.toFixed(2)} kg/s)`);
  check(f.breakNodeId === vessel && f.bedMatrixNodeId === bedId,
    `the discharge names the hole ('${f.breakNodeId}') and the bed ('${f.bedMatrixNodeId}')`);
  check(Math.abs(f.orificeDiameter - 0.2) < 1e-9, `orifice ${f.orificeDiameter.toFixed(3)} m`);

  // What the stream is drawn from: one pebble, the pebbles per second and the
  // granular discharge velocity
  const mPebble = pebbleMass(f.bulkDensity, f.pebbleDiameter);
  const perSecond = f.massFlow / mPebble;
  const area = (Math.PI / 4) * f.orificeDiameter * f.orificeDiameter;
  const speed = f.massFlow / (f.bulkDensity * area);
  console.log(`  stream: ${mPebble.toFixed(3)} kg per pebble, ${perSecond.toFixed(0)} pebbles/s ` +
    `at ${speed.toFixed(2)} m/s out of the hole`);
  check(mPebble > 0.15 && mPebble < 0.3, 'a 60 mm graphite pebble weighs ~0.2 kg');
  check(perSecond > 10 && perSecond < 200, 'the stream is a visible dribble, not a blur');
  check(speed > 0.05 && speed < 2, 'granular discharge is slow, not a jet');

  // The column the stream is drawn as: as wide as the hole where it leaves,
  // necking down by continuity as gravity accelerates it, and going sparse
  // rather than sub-pebble once it is one pebble across
  const sec = (v: number) =>
    fallingColumnSection(f.orificeDiameter, f.pebbleDiameter, speed, v);
  const atHole = sec(speed);
  check(Math.abs(atHole.diameter - f.orificeDiameter) < 1e-12 && atHole.fill === 1,
    `the falling column leaves at the hole's own width (${atHole.diameter.toFixed(3)} m), packed`);
  const quadrupled = sec(4 * speed);
  check(Math.abs(quadrupled.diameter - f.orificeDiameter / 2) < 1e-12 && quadrupled.fill === 1,
    'and halves in width once it is going four times as fast (A v = A0 v0)');
  // 12 m is the fall the chute break actually has, and it is a long way: by
  // the floor the stream is far faster than it left, so continuity has long
  // since asked for less than one pebble across
  const vEnd = Math.sqrt(speed * speed + 2 * 9.81 * 12);
  const atFloor = sec(vEnd);
  console.log(`  column: ${(atHole.diameter * 1000).toFixed(0)} mm packed at the hole -> ` +
    `${(atFloor.diameter * 1000).toFixed(0)} mm at ${(atFloor.fill * 100).toFixed(0)}% packed ` +
    `after a 12 m fall (${vEnd.toFixed(1)} m/s)`);
  check(Math.abs(atFloor.diameter - f.pebbleDiameter) < 1e-12,
    'a long fall necks the column to exactly one pebble across, never thinner');
  check(atFloor.fill < 0.2,
    `and strings the pebbles out with gaps instead (${(atFloor.fill * 100).toFixed(0)}% packed)`);

  // Spilled pebbles are drawn at the size they are in the core, stream and heap alike
  const placed = collectPebbleSpill(
    pebbleSpillFlows(sim.state), pebbleHeapStates(sim.state), () => 900,
    () => ({ y: 500, x0: 0, x1: 1000, pxPerMeter: 20 }), () => ({ x: 500, y: 300, angle: 0 }), () => 500, () => 0.15);
  check(placed.streams.length > 0 && placed.streams.every(s => s.drawnDiameter === 0.15)
    && placed.heapMarks.length > 0 && placed.heapMarks.every(h => Math.abs(h.pebbleDiameterPx - 3) < 1e-12),
    'the falling pebbles and the heap are drawn at the size the core\'s are');
  const drawnBed = pebbleBedShape(1.2, 9, f.pebbleDiameter, -2);
  check(drawnPebbleDiameter(drawnBed, f.pebbleDiameter, 1e4) >= f.pebbleDiameter
    && Math.abs(drawnPebbleDiameter(drawnBed, f.pebbleDiameter, 10) - 0.5) < 1e-12,
    'which is never under life size, nor too small to be seen');

  // The rim must stay the pebbles' own colour: a fixed dark rim is most of a
  // small cone, which turned a zoomed-out heap into the outline colour
  const hot = getFuelColor(1200);
  const rim = pebbleRimColor(hot);
  const rgb = (css: string) => (css.match(/\d+/g) ?? []).map(Number);
  const [hr, hg, hb] = rgb(hot), [rr, rg2, rb] = rgb(rim);
  console.log(`  rim: ${hot} -> ${rim}`);
  check(rr < hr && rr > 0, 'the rim is a darkened pebble colour, not black');
  check(hr > hb ? rr > rb : true, 'and keeps the pebbles\' hue rather than going grey');
  check(!(rr === rg2 && rg2 === rb) || hr === hg,
    'a coloured pebble does not get a grey rim');

  // The heap the view draws is the cone the heap's own cooling uses
  const heaps = pebbleHeapStates(sim.state);
  const landed = heaps.find(h => h.regionNodeId === f.regionNodeId)!;
  const geo = heapGeometry(landed.mass, f.bulkDensity);
  check(Math.abs(landed.radius - geo.radius) < 1e-12 && Math.abs(landed.height - geo.height) < 1e-12,
    `the drawn cone is the modelled one (r ${landed.radius.toFixed(2)} m, h ${landed.height.toFixed(2)} m)`);
  check(landed.sourceMatrixNodeId === bedId, 'the heap knows which bed it came out of');
  check(landed.fedByBreakNodeId === vessel,
    `the heap knows which hole fed it ('${landed.fedByBreakNodeId}'), so it piles up under the ` +
    `stream rather than under the middle of the vessel`);
  // The pile must not move once the bed stops draining: a burst stays burst,
  // so the hole is still named after the discharge has gone
  sim.state.flowConnections.find(c => c.id === `break-${vessel}`)!.flowArea = 0;
  const after = pebbleHeapStates(sim.state).find(h => h.regionNodeId === f.regionNodeId)!;
  check(after.fedByBreakNodeId === vessel,
    'and still knows it once the discharge has stopped (the pile does not jump)');
  check(landed.radius > landed.height, 'a heap of spheres is wider than it is tall');

  // The drawn bed surface: the fraction left is what the operator's own bed
  // height uses, so the drawing and the physics fall together
  const fill = pieceFraction(sim.state.thermalNodes.get(bedId)!);
  check(fill < 1 && Math.abs((1 - fill) - (m0 - m1) / m0) < 1e-3,
    `the drawn bed surface has fallen to ${(fill * 100).toFixed(2)}% of the active height`);
}

if (failures) {
  console.log(`\n${failures} pebble spill check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll pebble spill checks passed');
