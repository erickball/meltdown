/**
 * Two dead-end volumes on one flow path, and how they mix.
 *
 * A single connection carries one signed flow, and between two dead ends that
 * flow is zero: there is nowhere for mass to go. Before this work that was the
 * end of it - the two volumes could hold helium and air forever, at any
 * temperature difference, and nothing crossed between them.
 *
 * Really they overturn whenever the density difference is upside down
 * (exchange-flow.ts), on a timescale of minutes to hours, and diffuse when it
 * is not (path-diffusion.ts), on a timescale of months. This suite pins the
 * orientation rules, the two interfacial limits on a gas-liquid pair, and
 * that the mixing is conservative - it must not manufacture a pressure
 * difference across a path carrying no flow.
 *
 *   npx tsx scripts/check-dead-end-mixing.ts
 */

import { test, assert, assertBetween, report, buildSim, run } from './lib/sim-harness';
import { saturationPressure, surfaceTension } from '../src/simulation/water-properties';
import { pathExchange } from '../src/simulation/operators/exchange-flow';
import { createZeroRates } from '../src/simulation/rk45-solver';
import { PathDiffusionRateOperator } from '../src/simulation/operators/path-diffusion';
import { totalMoles, GAS_PROPERTIES } from '../src/simulation/gas-properties';
import type { SimulationState } from '../src/simulation/types';
import type { PlantComponent, Connection } from '../src/types';

const T = 300;

/**
 * A sealed gas-filled tank. 3 m wide, 3 m tall (~21 m3), no liquid, standing
 * at `elevation`, with one port at the height the line leaves it.
 */
function gasTank(
  id: string, elevation: number, ncg: Record<string, number>, portY: number, temperature = T,
): [string, PlantComponent] {
  return [id, {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0,
    elevation, height: 3, width: 3, fillLevel: 0, pressureRating: 10,
    fluid: { temperature, pressure: saturationPressure(temperature), phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: ncg,
    ports: [{ id: `${id}-p`, position: { x: 0, y: portY }, direction: 'both' }],
  } as unknown as PlantComponent];
}

/** A water tank, `fillLevel` full, with one port at the height the line leaves it. */
function waterTank(id: string, elevation: number, fillLevel: number, portY: number): [string, PlantComponent] {
  return [id, {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0,
    elevation, height: 3, width: 3, fillLevel, pressureRating: 10,
    fluid: { temperature: T, pressure: saturationPressure(T), phase: 'two-phase', quality: 1e-5, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: `${id}-p`, position: { x: 0, y: portY }, direction: 'both' }],
  } as unknown as PlantComponent];
}

const AIR = { N2: 0.79, O2: 0.21 };
const HELIUM = { He: 1 };

/** One line between two tanks, and nothing else: both ends are dead ends. */
function joined(
  lower: [string, PlantComponent], upper: [string, PlantComponent],
  opts: { bore?: number; length?: number; K?: number } = {},
) {
  const bore = opts.bore ?? 0.1;
  const connections: Connection[] = [{
    fromComponentId: lower[0], fromPortId: `${lower[0]}-p`,
    toComponentId: upper[0], toPortId: `${upper[0]}-p`,
    flowArea: Math.PI * 0.25 * bore * bore,
    length: opts.length ?? 4,
    ...(opts.K !== undefined ? { resistanceCoeff: opts.K } : {}),
  } as unknown as Connection];
  const sim = buildSim([lower, upper], connections);
  const conn = sim.state.flowConnections[0];
  assert(conn !== undefined, 'the two tanks should be joined by one connection');
  // The factory derives the bore from the area it was given, so this only
  // pins what these tests assume rather than correcting it.
  assert(Math.abs(conn.hydraulicDiameter - bore) < 1e-9,
    `the factory should give a ${bore} m bore for this area, gave ${conn.hydraulicDiameter}`);
  return { sim, conn };
}

function moles(state: SimulationState, id: string, species: string): number {
  return (state.flowNodes.get(id)!.fluid.ncg as any)?.[species] ?? 0;
}

// ===========================================================================
// Orientation: what the buoyancy has to act over
// ===========================================================================

test('Heavy gas held above light overturns: a riser between two dead ends exchanges', () => {
  // Helium below, air 6 m above it, joined top-to-bottom: upside down.
  const { sim, conn } = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0));
  assert(Math.abs(conn.elevation) > 5, `the line should rise ~6 m, got ${conn.elevation.toFixed(2)} m`);
  const ex = pathExchange(sim.state, conn);
  assert(ex !== null, 'air standing over helium should overturn');
  // The rise, not the bore, is the extent: Q ~ A Cd sqrt(g' H) with H = 6 m
  console.log(`  upside down: ${(ex!.volumeFlow * 1e3).toFixed(2)} L/s each way ` +
    `(${(ex!.heavy.massFlow * 1e3).toFixed(1)} g/s of air down, ${(ex!.light.massFlow * 1e3).toFixed(1)} g/s of helium up)`);
  assert(ex!.heavy.massFlow > ex!.light.massFlow, 'the heavy leg must carry more mass at equal volume');
  assert(Math.abs(ex!.heavy.massFlow / ex!.light.massFlow - 1.2 / 0.164) < 2,
    'the two legs should differ in mass about as air and helium differ in density');
});

test('The same pair the right way up is stably stratified and does NOT exchange', () => {
  // Air below, helium 6 m above it: already sorted, nothing to overturn.
  const { sim, conn } = joined(gasTank('lo', 0, AIR, 3), gasTank('hi', 6, HELIUM, 0));
  const ex = pathExchange(sim.state, conn);
  assert(ex === null,
    `a right-way-up riser must not exchange, got ${ex ? (ex.volumeFlow * 1e3).toFixed(3) + ' L/s' : 'null'}`);
});

test('A horizontal line exchanges across its bore, far less than a riser over its rise', () => {
  const riser = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0));
  const flat = joined(gasTank('lo', 0, HELIUM, 1.5), gasTank('hi', 0, AIR, 1.5));
  assert(Math.abs(flat.conn.elevation) < 1e-9, `the flat line should have no rise, got ${flat.conn.elevation}`);
  const qRiser = pathExchange(riser.sim.state, riser.conn)!.volumeFlow;
  const qFlat = pathExchange(flat.sim.state, flat.conn)!.volumeFlow;
  assert(qFlat > 0, 'a horizontal line still sorts across its bore');
  // Extent 6 m against 0.1 m, and Q goes as sqrt(H): about 7.7x
  const ratio = qRiser / qFlat;
  console.log(`  riser ${(qRiser * 1e3).toFixed(2)} L/s vs flat ${(qFlat * 1e3).toFixed(2)} L/s, ratio ${ratio.toFixed(2)} (sqrt(6/0.1) = 7.75)`);
  assertBetween(ratio, 7.0, 8.5, 'riser/flat exchange ratio should follow sqrt(H)');
});

test('A more resistive line exchanges more slowly, as 1/sqrt(K)', () => {
  const a = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0), { K: 4 });
  const b = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0), { K: 16 });
  const qa = pathExchange(a.sim.state, a.conn)!.volumeFlow;
  const qb = pathExchange(b.sim.state, b.conn)!.volumeFlow;
  console.log(`  K=4: ${(qa * 1e3).toFixed(2)} L/s, K=16: ${(qb * 1e3).toFixed(2)} L/s, ratio ${(qb / qa).toFixed(3)}`);
  assert(Math.abs(qb / qa - 0.5) < 0.01, `Cd = 1/sqrt(K) should halve the exchange, got ${(qb / qa).toFixed(4)}`);
});

// ===========================================================================
// What holds a gas-liquid interface
// ===========================================================================

test('A narrow riser of water over gas hangs on its meniscus; a wide one drains', () => {
  // Water 4 m up, gas below, joined bottom-to-top: upside down and liquid.
  const narrow = joined(gasTank('lo', 0, AIR, 1.5), waterTank('hi', 4, 0.8, 0), { bore: 0.002 });
  const wide = joined(gasTank('lo', 0, AIR, 1.5), waterTank('hi', 4, 0.8, 0), { bore: 0.1 });
  const exNarrow = pathExchange(narrow.sim.state, narrow.conn);
  const exWide = pathExchange(wide.sim.state, wide.conn);
  const dPcap = 4 * surfaceTension(T) / 0.002;
  console.log(`  2 mm bore holds ${dPcap.toFixed(0)} Pa of meniscus: ` +
    `${exNarrow ? (exNarrow.volumeFlow * 1e6).toFixed(2) + ' mL/s' : 'hangs'}; ` +
    `100 mm bore: ${exWide ? (exWide.volumeFlow * 1e3).toFixed(2) + ' L/s' : 'hangs'}`);
  assert(exWide !== null, 'a 100 mm line should let the water fall and the gas up past it');
  assert(exNarrow === null || exNarrow.volumeFlow < 0.01 * exWide!.volumeFlow,
    'a 2 mm line should be held by surface tension, not drain freely');
});

test('Counter-current flooding, not free fall, sets how fast a riser drains against its own vent', () => {
  const { sim, conn } = joined(gasTank('lo', 0, AIR, 1.5), waterTank('hi', 4, 0.8, 0), { bore: 0.1 });
  const ex = pathExchange(sim.state, conn)!;
  const A = conn.flowArea;
  // Wallis at equal counter-current volume flows, the closed form the model
  // uses, weighted by how much of a duct this path is (L/(L+D), ~0.98 here)
  const duct = conn.length / (conn.length + conn.hydraulicDiameter);
  const qFlood = A * 0.88 * 0.88 * Math.sqrt(9.81 * conn.hydraulicDiameter * (997 - 1.2))
    / Math.pow(Math.pow(997, 0.25) + Math.pow(1.2, 0.25), 2);
  // Free fall down a 4 m line would be an order faster
  const qFree = A * Math.sqrt(2 * 9.81 * 4);
  console.log(`  drains at ${(ex.volumeFlow * 1e3).toFixed(2)} L/s; Wallis ${(qFlood * 1e3).toFixed(2)} L/s ` +
    `(duct-likeness ${duct.toFixed(2)}), free fall ${(qFree * 1e3).toFixed(1)} L/s`);
  assert(ex.volumeFlow < 0.3 * qFree, 'flooding must hold it well below free fall');
  // On the Wallis scale rather than exactly at it: flooding is composed as a
  // resistance in series weighted by how much of the opening really is gas
  // against liquid (0.8 here - the tank's draw over this span is a fifth gas),
  // so the composed limit asymptotes to Q_flood/sqrt(phi), some 13% above the
  // pure value. The fifth of the trade that is gas against gas has nothing to
  // flood.
  assertBetween(ex.volumeFlow / qFlood, 0.7, 1.3,
    `the drain rate should land on the Wallis scale (${(qFlood * 1e3).toFixed(2)} L/s)`);
});

test('A hole in a wall is not a duct: the same trade is not flooding-limited', () => {
  // The one thing that separates an opening from a pipe. Same bore, same
  // fluids, same extent - only the run differs, and with no run there is no
  // shared traverse for the counter-current to choke in, so the layered
  // orifice law stands on its own.
  const pipe = joined(gasTank('lo', 0, AIR, 1.5), waterTank('hi', 4, 0.8, 0), { bore: 0.1, length: 20 });
  const hole = joined(gasTank('lo', 0, AIR, 1.5), waterTank('hi', 4, 0.8, 0), { bore: 0.1, length: 0.001 });
  const qPipe = pathExchange(pipe.sim.state, pipe.conn)!.volumeFlow;
  const qHole = pathExchange(hole.sim.state, hole.conn)!.volumeFlow;
  const ductPipe = 20 / (20 + 0.1), ductHole = 0.001 / (0.001 + 0.1);
  console.log(`  20 m pipe (duct-likeness ${ductPipe.toFixed(3)}): ${(qPipe * 1e3).toFixed(2)} L/s; ` +
    `1 mm wall (${ductHole.toFixed(3)}): ${(qHole * 1e3).toFixed(2)} L/s`);
  assert(qHole > qPipe, 'an opening should out-trade a duct of the same bore, having nothing to flood');
});

// ===========================================================================
// The diffusion floor
// ===========================================================================

test('Diffusion swaps moles without moving any: no pressure is manufactured', () => {
  // Same density either side (equal pressure and temperature), different gas:
  // nothing to overturn, so diffusion is the only term acting.
  const { sim } = joined(gasTank('lo', 0, { N2: 1 }, 1.5), gasTank('hi', 0, { Ar: 1 }, 1.5));
  const rates = new PathDiffusionRateOperator().computeRates(sim.state);
  const loRates = rates.flowNodes.get('lo')!;
  const hiRates = rates.flowNodes.get('hi')!;
  assert(loRates.dNcg !== undefined && hiRates.dNcg !== undefined, 'species should be diffusing');
  const dNlo = totalMoles(loRates.dNcg!);
  const dNhi = totalMoles(hiRates.dNcg!);
  const scale = Math.abs(loRates.dNcg!.N2) + Math.abs(loRates.dNcg!.Ar);
  assert(scale > 0, 'nitrogen and argon should be crossing');
  console.log(`  N2 ${loRates.dNcg!.N2.toExponential(3)} mol/s, Ar ${loRates.dNcg!.Ar.toExponential(3)} mol/s, ` +
    `net ${dNlo.toExponential(2)} / ${dNhi.toExponential(2)} mol/s (scale ${scale.toExponential(2)})`);
  assert(Math.abs(dNlo) < 1e-12 * scale, `net molar flux must be zero, got ${dNlo.toExponential(3)} mol/s`);
  assert(Math.abs(dNhi) < 1e-12 * scale, `net molar flux must be zero, got ${dNhi.toExponential(3)} mol/s`);
  // and each species goes down its own gradient
  assert(loRates.dNcg!.N2 < 0 && loRates.dNcg!.Ar > 0, 'nitrogen should leave the N2 side and argon enter it');
});

test('Diffusion and conduction conserve what they move', () => {
  // A temperature difference as well, so both terms are live at once.
  const { sim } = joined(gasTank('lo', 0, { N2: 1 }, 1.5), gasTank('hi', 0, { He: 1 }, 1.5, 400));
  const rates = new PathDiffusionRateOperator().computeRates(sim.state);
  const loRates = rates.flowNodes.get('lo')!;
  const hiRates = rates.flowNodes.get('hi')!;
  const dE = loRates.dEnergy + hiRates.dEnergy;
  const scale = Math.abs(loRates.dEnergy) + Math.abs(hiRates.dEnergy);
  console.log(`  energy ${loRates.dEnergy.toExponential(3)} + ${hiRates.dEnergy.toExponential(3)} = ${dE.toExponential(2)} W`);
  assert(scale > 0, 'a 100 K difference should be conducting');
  assert(Math.abs(dE) < 1e-12 * scale, `energy must balance, got ${dE.toExponential(3)} W out of ${scale.toExponential(3)} W`);
  assert(hiRates.dEnergy < 0, 'the hot end should be losing energy');
  for (const species of ['N2', 'He'] as const) {
    const net = (loRates.dNcg?.[species] ?? 0) + (hiRates.dNcg?.[species] ?? 0);
    assert(Math.abs(net) < 1e-15, `${species} must be conserved, got ${net.toExponential(3)} mol/s`);
  }
});

test('Nothing diffuses through a shut valve', () => {
  const { sim, conn } = joined(gasTank('lo', 0, { N2: 1 }, 1.5), gasTank('hi', 0, { Ar: 1 }, 1.5));
  const open = new PathDiffusionRateOperator().computeRates(sim.state);
  assert(open.flowNodes.get('lo')?.dNcg !== undefined, 'an open line should diffuse');
  sim.state.components.valves.set('v', {
    id: 'v', label: 'V', connectedFlowPath: conn.id, position: 0,
  } as any);
  const shut = new PathDiffusionRateOperator().computeRates(sim.state);
  const dNcg = shut.flowNodes.get('lo')?.dNcg;
  assert(dNcg === undefined || Math.abs(totalMoles(dNcg)) === 0, 'a shut valve should pass nothing');
  assert(pathExchange(sim.state, conn) === null, 'and it should carry no exchange either');
});

// ===========================================================================
// The whole thing, integrated
// ===========================================================================

test('Two dead-end volumes really do mix: helium and air equalise, conservatively', () => {
  const { sim } = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0));
  const he0 = moles(sim.state, 'lo', 'He');
  const n20 = moles(sim.state, 'hi', 'N2');
  const he0hi = moles(sim.state, 'hi', 'He');
  assert(he0 > 0 && n20 > 0 && he0hi === 0, 'the upper tank should start with no helium');

  run(sim, 1800, 0.5);

  const heHi = moles(sim.state, 'hi', 'He');
  const heLo = moles(sim.state, 'lo', 'He');
  const n2Lo = moles(sim.state, 'lo', 'N2');
  const n2Hi = moles(sim.state, 'hi', 'N2');
  console.log(`  after 30 min: helium ${he0.toFixed(0)} -> ${heLo.toFixed(0)} mol below, 0 -> ${heHi.toFixed(0)} above ` +
    `(${(100 * heHi / he0).toFixed(0)}% crossed); nitrogen ${n20.toFixed(0)} -> ${n2Hi.toFixed(0)} above, ${n2Lo.toFixed(0)} below`);
  assert(heHi > 0.05 * he0, `helium should have reached the upper tank, only ${(100 * heHi / he0).toFixed(1)}% did`);
  assert(n2Lo > 0.05 * n20, `nitrogen should have come down, only ${(100 * n2Lo / n20).toFixed(1)}% did`);
  // Conservative: the pair is sealed, so every species' total is untouched
  assert(Math.abs((heLo + heHi) / he0 - 1) < 1e-6,
    `helium must be conserved: ${he0.toFixed(3)} -> ${(heLo + heHi).toFixed(3)} mol`);
  assert(Math.abs((n2Lo + n2Hi) / n20 - 1) < 1e-6,
    `nitrogen must be conserved: ${n20.toFixed(3)} -> ${(n2Lo + n2Hi).toFixed(3)} mol`);
  // And it is a trade, not a pump: neither tank blows up against the other
  const pLo = sim.state.flowNodes.get('lo')!.fluid.pressure;
  const pHi = sim.state.flowNodes.get('hi')!.fluid.pressure;
  console.log(`  pressures ${(pLo / 1e5).toFixed(4)} / ${(pHi / 1e5).toFixed(4)} bar`);
  assert(Math.abs(pLo / pHi - 1) < 0.02, `the exchange must not drive the two apart: ${pLo.toFixed(0)} vs ${pHi.toFixed(0)} Pa`);
});

test('A stably stratified pair never overturns, through a whole run', () => {
  // NOT asserted on the integrated transfer: a dead-end pair built at one
  // pressure starts out of hydrostatic balance, and the one slosh that
  // settles it mixes a few mol irreversibly through the donor-cell scheme.
  // That is the initial condition's doing, it is dt-dependent, and it
  // predates all of this - so what is pinned here is the model's own verdict
  // at every step of the run, which is the thing this work decides.
  const { sim, conn } = joined(gasTank('lo', 0, AIR, 3), gasTank('hi', 6, HELIUM, 0));
  let active = 0, ticks = 0;
  run(sim, 1800, 0.5, () => {
    ticks++;
    if (pathExchange(sim.state, conn) !== null) active++;
  });
  console.log(`  exchange active on ${active} of ${ticks} ticks of a stable column`);
  assert(active === 0, `a stable column must never overturn, it did on ${active} of ${ticks} ticks`);
});

test('Diffusion is the floor it claims to be: orders below the exchange it backs up', () => {
  const stable = joined(gasTank('lo', 0, AIR, 3), gasTank('hi', 6, HELIUM, 0));
  const unstable = joined(gasTank('lo', 0, HELIUM, 3), gasTank('hi', 6, AIR, 0));

  // What diffusion alone moves across the stable pair, in mol/s of helium
  const dHe = Math.abs(new PathDiffusionRateOperator()
    .computeRates(stable.sim.state).flowNodes.get('lo')!.dNcg!.He);
  assert(dHe > 0, 'diffusion must be live where there is a gradient - it is the floor, not zero');

  // What the exchange moves across the unstable pair, same units: its light
  // leg is the helium one, and that end holds nothing else.
  const ex = pathExchange(unstable.sim.state, unstable.conn)!;
  const exHe = ex.light.massFlow / GAS_PROPERTIES.He.molecularWeight;

  const ratio = exHe / dHe;
  console.log(`  diffusion ${dHe.toExponential(2)} mol/s vs exchange ${exHe.toExponential(2)} mol/s: ` +
    `exchange is ${ratio.toExponential(1)}x faster`);
  assert(ratio > 1e3, `the exchange should dwarf diffusion, ratio only ${ratio.toExponential(2)}`);
});

test('A slow operator is held through a step, a fast one is not', () => {
  const callsPerStep = (fastestRate: number) => {
    const { sim } = joined(gasTank('lo', 0, AIR, 1.5), gasTank('hi', 0, AIR, 1.5));
    let calls = 0;
    sim.solver.addRateOperator({
      name: 'Counter', fastestRate,
      computeRates: () => { calls++; return createZeroRates(); },
    });
    const r = sim.solver.advance(sim.state, 0.01);
    return calls / (r.metrics.subcycleCount + r.metrics.retriesThisFrame);
  };
  const slow = callsPerStep(1e-5), fast = callsPerStep(100);
  console.log(`  evaluations per step: ${slow} at 1e-5 /s, ${fast} at 100 /s`);
  assert(slow === 1, `an operator slow beside the step should be evaluated once, was ${slow} times`);
  assert(fast === 7, `one the step moves should be evaluated at every stage, was ${fast} times`);

  // and diffusion itself: slow in a tank
  const { sim } = joined(gasTank('lo', 0, { N2: 1 }, 1.5), gasTank('hi', 0, { He: 1 }, 1.5, 400));
  const op = new PathDiffusionRateOperator();
  const rates = op.computeRates(sim.state);
  const lo = rates.flowNodes.get('lo')!;
  const seen = Math.abs(lo.dNcg!.N2) / moles(sim.state, 'lo', 'N2');
  console.log(`  diffusion between two tanks: bound ${op.fastestRate.toExponential(1)} /s, nitrogen leaving at ${seen.toExponential(1)} /s`);
  assert(op.fastestRate >= seen, 'the reported rate must bound what is really happening');
  assert(op.fastestRate < 1e-3, 'and two tanks on a line are slow');
});

report('Dead-end mixing');
