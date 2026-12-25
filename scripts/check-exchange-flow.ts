/**
 * Two-way flow through a break (src/simulation/operators/exchange-flow.ts).
 *
 * A sealed tank of water inside a building, torn below its water line. One
 * connection can only carry one flow, so before the exchange model the tank
 * could only lose water as fast as something else made room for it: a
 * knife-edge manometer that sat draining at the rate the tank warmed (and
 * that any disturbance tipped into alternating whole-opening slugs of air
 * and water). With the exchange the water runs out of the lower part of the
 * tear while air comes in over it, and the tank drains down to the tear.
 *
 *   npx tsx scripts/check-exchange-flow.ts
 */

import { test, assert, assertBetween, report, buildSim, run } from './lib/sim-harness';
import { saturationPressure, surfaceTension } from '../src/simulation/water-properties';
import { applyScriptedBurst } from '../src/simulation/operators/burst-operator';
import { pathExchange, neutralPlane } from '../src/simulation/operators/exchange-flow';
import { drawAtEnd, drawCompositionAt } from '../src/simulation/operators/connection-hydraulics';
import type { PlantComponent, Connection } from '../src/types';

const T_WATER = 300;

function building(): [string, PlantComponent] {
  return ['bld', {
    id: 'bld', type: 'building', label: 'Building',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    shape: 'cylinder', height: 20, diameter: 30, wallThickness: 0.5, steelFraction: 0.05,
    pressureRating: 4, fillLevel: 0,
    fluid: { temperature: T_WATER, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: 'bld-p', position: { x: 0, y: 15 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

// 4 m wide, 16 m tall (width = sqrt(height): the hydrostatic model's own
// shape, so its level is the drawn level), 80% full, air above, SEALED.
function tank(): [string, PlantComponent] {
  return ['tnk', {
    id: 'tnk', type: 'tank', label: 'Sealed Tank',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 4, height: 16, wallThickness: 0.012, fillLevel: 0.8, pressureRating: 10,
    fluid: { temperature: T_WATER, pressure: saturationPressure(T_WATER), phase: 'two-phase', quality: 1e-5, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    containedBy: 'bld',
    ports: [{ id: 'tnk-top', position: { x: 0, y: -8 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

const connections: Connection[] = [];
const TEAR_Z = 6;        // m up the tank side, ~6.8 m under water
const TEAR_H = 0.4;      // m - a 40 cm tall tear...
const TEAR_A = 0.12;     // m2 - ...30 cm wide

function torn(openingHeight = TEAR_H) {
  const sim = buildSim([building(), tank()], connections);
  applyScriptedBurst(sim.state, 'tnk', { area: TEAR_A, elevation: TEAR_Z, openingHeight });
  const conn = sim.state.flowConnections.find(c => c.id === 'break-tnk')!;
  return { sim, conn };
}

test('At zero net flow the exchange is the layered orifice law (neutral plane high for water against air)', () => {
  const { sim, conn } = torn();
  conn.massFlowRate = 0;
  const ex = pathExchange(sim.state, conn);
  assert(ex !== null, 'a tear under water into air should exchange');
  const tnk = sim.state.flowNodes.get('tnk')!;
  const bld = sim.state.flowNodes.get('bld')!;
  const rh = drawCompositionAt(tnk, conn.fromElevation, 0, conn.fromPhaseTolerance, conn.fromOpeningHeight).rho;
  const rl = drawCompositionAt(bld, conn.toElevation, 0, conn.toPhaseTolerance, conn.toOpeningHeight).rho;
  const Cd = conn.breakDischargeCoeff!;
  const W = TEAR_A / TEAR_H;
  // Q_h(z_n) = Q_l(z_n): z_n^1.5 / sqrt(rho_h) = (H - z_n)^1.5 / sqrt(rho_l)
  const zn = TEAR_H / (1 + Math.cbrt(rl / rh));
  // The meniscus across the tear holds 4 sigma / D of the buoyancy head, and
  // only what is left of it drives the exchange (Q goes as sqrt(head)). On a
  // tear this wide it is a 0.01% correction; on a narrow bore it is the whole
  // story - see the capillary tests below.
  const dP_cap = 4 * surfaceTension(T_WATER) / conn.hydraulicDiameter;
  const headFactor = Math.sqrt(1 - dP_cap / ((rh - rl) * 9.81 * TEAR_H));
  const bare = (2 / 3) * Cd * W * headFactor * Math.sqrt(2 * 9.81 * (rh - rl) / rh) * Math.pow(zn, 1.5);
  // A tear is a SHORT duct rather than a mathematical plane - 10 cm of wall
  // across a 39 cm hole - so a fifth of the Wallis flooding resistance
  // applies (ductLikeness = L/(L+D) = 0.20), holding it ~8% under the bare
  // orifice law. A hole in a thinner wall keeps more of it; see the test
  // below that separates the two.
  const duct = conn.length / (conn.length + conn.hydraulicDiameter);
  const qFlood = TEAR_A * 0.88 * 0.88 * Math.sqrt(9.81 * conn.hydraulicDiameter * (rh - rl))
    / Math.pow(Math.pow(rh, 0.25) + Math.pow(rl, 0.25), 2);
  const ratio = bare / qFlood;
  const expected = bare / Math.sqrt(1 + duct * ratio * ratio);
  const err = Math.abs(ex!.volumeFlow / expected - 1);
  console.log(`  rho ${rh.toFixed(0)} / ${rl.toFixed(2)} kg/m3, neutral plane ${(zn / TEAR_H * 100).toFixed(0)}% up the tear, ` +
    `exchange ${(ex!.volumeFlow * 1e3).toFixed(1)} L/s (closed form ${(expected * 1e3).toFixed(1)})`);
  assert(err < 1e-6, `exchange ${ex!.volumeFlow} m3/s vs closed form ${expected} m3/s`);
  assert(Math.abs(ex!.heavy.massFlow / rh - ex!.light.massFlow / rl) < 1e-9 * ex!.volumeFlow,
    'the two legs must carry equal volumes');
});

test('A thin slit of the same area exchanges as sqrt(H): capacity goes as W H^1.5', () => {
  const a = torn(TEAR_H); a.conn.massFlowRate = 0;
  const b = torn(TEAR_H / 16); b.conn.massFlowRate = 0;
  const qa = pathExchange(a.sim.state, a.conn)!.volumeFlow;
  const qb = pathExchange(b.sim.state, b.conn)!.volumeFlow;
  console.log(`  ${(TEAR_H * 100).toFixed(0)} cm tall: ${(qa * 1e3).toFixed(1)} L/s; ${(TEAR_H / 16 * 100).toFixed(1)} cm slit: ${(qb * 1e3).toFixed(1)} L/s`);
  // W H^1.5 on its own gives exactly a quarter for a sixteenth of the height.
  // Flooding bends it a little the other way: both openings have the same
  // area and so the same flooding capacity, and it is the BIGGER exchange
  // that runs closer to the limit, so the square is held back more than the
  // slit and the ratio lands near 0.27 rather than 0.25.
  assertBetween(qb / qa, 0.25, 0.29, `slit/square ratio (W H^1.5 alone gives 0.25)`);
});

test('A pinhole is held shut by its own meniscus; a wide tear is not', () => {
  // A meniscus across a bore D holds 4 sigma / D, and only the buoyancy head
  // beyond that drives anything. Over a 40 cm tear that is 0.7 Pa against
  // 3.9 kPa - nothing. Over a 2 mm one it is 143 Pa against the 0.02 Pa the
  // same 2 mm of extent is worth, so no counter-current can start: water
  // cannot leave a pinhole until something else lets air in, which is why a
  // punctured can does not glug from one hole.
  const wide = torn(TEAR_H);
  wide.conn.massFlowRate = 0;
  assert(pathExchange(wide.sim.state, wide.conn) !== null, 'a 40 cm tear exchanges freely');

  const pin = torn(0.002);
  pin.conn.flowArea = Math.PI * 0.001 * 0.001;
  pin.conn.hydraulicDiameter = 0.002;
  pin.conn.massFlowRate = 0;
  const dPcap = 4 * surfaceTension(T_WATER) / 0.002;
  const ex = pathExchange(pin.sim.state, pin.conn);
  console.log(`  a 2 mm hole holds ${dPcap.toFixed(0)} Pa of meniscus against ` +
    `${(996 * 9.81 * 0.002).toFixed(2)} Pa of buoyancy: ${ex ? 'exchanges' : 'held shut'}`);
  assert(ex === null, 'surface tension should hold a 2 mm hole shut against counter-current');
});

test('A net flow past what the opening can run against shuts the exchange', () => {
  const { sim, conn } = torn();
  conn.massFlowRate = 0;
  const q0 = pathExchange(sim.state, conn)!.volumeFlow;
  conn.massFlowRate = 0.5 * q0 * 1000;     // half the exchange, outward
  const half = pathExchange(sim.state, conn);
  assert(half !== null && half.volumeFlow < q0 && half.volumeFlow > 0,
    'a moderate outflow should narrow the counter-current, not end it');
  conn.massFlowRate = 50 * q0 * 1000;      // far past it, outward
  assert(pathExchange(sim.state, conn) === null, 'a strong outflow leaves no room for air to come in');
  conn.massFlowRate = -50 * q0 * 1.2;      // far past it, inward (air)
  assert(pathExchange(sim.state, conn) === null, 'a strong inflow leaves no room for water to go out');
});

test('The torn tank drains down to the tear while air comes in, then stops', () => {
  const { sim } = torn();
  const tnk0 = sim.state.flowNodes.get('tnk')!;
  const water0 = tnk0.fluid.mass;
  const gas0 = Object.values(tnk0.fluid.ncg ?? {}).reduce((x, y) => x + y, 0);
  // Water down to the bottom of the tear: 4 m wide, so pi m2 per metre
  const areaPerM = Math.PI * 4;
  const waterAtTear = (TEAR_Z - TEAR_H / 2) * areaPerM * 996;
  run(sim, 900, 0.5);
  const tnk = sim.state.flowNodes.get('tnk')!;
  const gas = Object.values(tnk.fluid.ncg ?? {}).reduce((x, y) => x + y, 0);
  console.log(`  water ${(water0 / 1e3).toFixed(1)} -> ${(tnk.fluid.mass / 1e3).toFixed(1)} t ` +
    `(tear bottom holds ${(waterAtTear / 1e3).toFixed(1)} t), tank gas ${gas0.toFixed(0)} -> ${gas.toFixed(0)} mol, ` +
    `tank ${(tnk.fluid.pressure / 1e5).toFixed(3)} bar vs building ${(sim.state.flowNodes.get('bld')!.fluid.pressure / 1e5).toFixed(3)}`);
  assert(gas > gas0 * 1.5, 'air should have bubbled into the tank');
  assert(Math.abs(tnk.fluid.mass / waterAtTear - 1) < 0.05,
    `the tank should have drained to the tear (${(waterAtTear / 1e3).toFixed(1)} t), holds ${(tnk.fluid.mass / 1e3).toFixed(1)} t`);
});

// A tank of water standing over an empty one, on a riser whose check valve
// lets flow UP only: heavy over light, which is what drives an exchange.
function checkedRiser() {
  const vessel = (id: string, elevation: number, fillLevel: number): [string, PlantComponent] => [id, {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0, elevation,
    width: 2, height: 4, wallThickness: 0.012, fillLevel, pressureRating: 10,
    fluid: { temperature: T_WATER, pressure: saturationPressure(T_WATER), phase: fillLevel > 0 ? 'two-phase' : 'vapor',
      quality: fillLevel > 0 ? 1e-5 : 1, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: `${id}-p`, position: { x: 0, y: fillLevel > 0 ? 2 : -2 }, direction: 'both' }],
  } as unknown as PlantComponent];
  const valve: [string, PlantComponent] = ['chk', {
    id: 'chk', type: 'valve', valveType: 'check', label: 'Check',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 7,
    diameter: 0.2, opening: 0, crackingPressure: 1000, volume: 0.1, pressureRating: 10,
    fluid: { temperature: T_WATER, pressure: saturationPressure(T_WATER), phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: 'chk-in', position: { x: -0.1, y: 0 }, direction: 'in' }, { id: 'chk-out', position: { x: 0.1, y: 0 }, direction: 'out' }],
  } as unknown as PlantComponent];
  const sim = buildSim([vessel('low', 0, 0), vessel('high', 10, 0.8), valve], [
    { fromComponentId: 'low', fromPortId: 'low-p', toComponentId: 'chk', toPortId: 'chk-in',
      fromElevation: 4, toElevation: 0, flowArea: 0.03, length: 3, resistanceCoeff: 1 },
    { fromComponentId: 'chk', fromPortId: 'chk-out', toComponentId: 'high', toPortId: 'high-p',
      fromElevation: 0, toElevation: 0, flowArea: 0.03, length: 3, resistanceCoeff: 1 },
  ] as unknown as Connection[]);
  const guard = [...sim.state.components.checkValves!.values()][0];
  const conn = sim.state.flowConnections.find(c => c.id === guard.connectedFlowPath)!;
  return { sim, conn };
}

test('A check valve passes no exchange: water standing on a seated one stays there', () => {
  const open = checkedRiser();
  open.sim.state.components.checkValves!.clear();
  open.conn.massFlowRate = 0;
  const q = pathExchange(open.sim.state, open.conn);
  assert(q !== null, 'the same riser with no check valve should overturn, or this test shows nothing');

  const { sim, conn } = checkedRiser();
  conn.massFlowRate = 0;
  assert(pathExchange(sim.state, conn) === null, 'seated, it is a wall to both streams');
  conn.massFlowRate = 0.01;
  assert(pathExchange(sim.state, conn) === null, 'nor does anything come back past a barely open one');
  conn.massFlowRate = 0;

  const highWater = sim.state.flowNodes.get('high')!.fluid.mass;
  run(sim, 60, 0.5);
  const lost = highWater - sim.state.flowNodes.get('high')!.fluid.mass;
  console.log(`  unguarded riser trades ${(q!.volumeFlow * 1e3).toFixed(1)} L/s each way; ` +
    `check valve in: ${lost.toFixed(3)} kg of ${highWater.toFixed(0)} lost in 60 s`);
  assert(Math.abs(lost) < 1, `the tank lost ${lost} kg back through its check valve`);
});

test('A line that climbs to a nozzle in the gas draws gas there, not the water below the nozzle', () => {
  // 2.4 m of water in the upper tank, its nozzle 1.1 m clear of the surface,
  // and a 4 m riser up to it. Gas at both ends: there is nothing heavy to fall.
  const vessel = (id: string, elevation: number, fillLevel: number): [string, PlantComponent] => [id, {
    id, type: 'tank', label: id,
    position: { x: 0, y: 0 }, rotation: 0, elevation,
    width: 2, height: 4, wallThickness: 0.012, fillLevel, pressureRating: 10,
    fluid: { temperature: T_WATER, pressure: saturationPressure(T_WATER), phase: fillLevel > 0 ? 'two-phase' : 'vapor',
      quality: fillLevel > 0 ? 1e-5 : 1, flowRate: 0 },
    initialNcg: { N2: 0.79, O2: 0.21 },
    ports: [{ id: `${id}-p`, position: { x: 0, y: -1.5 }, direction: 'both' }],
  } as unknown as PlantComponent];
  const sim = buildSim([vessel('low', 0, 0), vessel('high', 4, 0.6)], [
    { fromComponentId: 'low', fromPortId: 'low-p', toComponentId: 'high', toPortId: 'high-p',
      fromElevation: 3.5, toElevation: 3.5, flowArea: 0.03, length: 4, resistanceCoeff: 1 },
  ] as unknown as Connection[]);
  const conn = sim.state.flowConnections[0];
  conn.massFlowRate = 0;
  const ex = pathExchange(sim.state, conn);
  const heavy = ex ? ex.heavy.massFlow / ex.volumeFlow : 0;
  console.log(`  heavy leg ${ex ? `${heavy.toFixed(2)} kg/m3 at ${ex.heavy.massFlow.toFixed(4)} kg/s` : 'none'}`);
  assert(heavy < 2, `the heavy stream should be gas, not water: ${heavy} kg/m3`);
});

test('The neutral plane solve lands where plain bisection does', () => {
  let seed = 1, worst = 0;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let n = 0; n < 5000; n++) {
    const H = 10 ** (-3 + 4 * rnd()), kh = 10 ** (-5 + 5 * rnd());
    const kl = kh * 10 ** (2 * rnd());       // up to 100:1, water against gas is ~30:1
    const p = H * Math.sqrt(H);
    // Anywhere the extent can carry, and hard up against either end of it
    const edge = 10 ** (-12 * rnd());
    const share = n % 3 === 0 ? rnd() : n % 3 === 1 ? edge : 1 - edge;
    const qNet = -kl * p + share * (kh + kl) * p;
    if (!(qNet > -kl * p && qNet < kh * p)) continue;
    let lo = 0, hi = H;
    for (let i = 0; i < 200; i++) {
      const z = 0.5 * (lo + hi);
      if (kh * z ** 1.5 - kl * (H - z) ** 1.5 < qNet) lo = z; else hi = z;
    }
    worst = Math.max(worst, Math.abs(neutralPlane(qNet, H, kh, kl) - lo) / H);
  }
  console.log(`  worst disagreement ${worst.toExponential(1)} of the extent over 5000 cases`);
  assert(worst < 1e-12, `the two solves disagree by ${worst} of the extent`);
});

test('The early rule-out never cuts a trade short of the net flow that ends it', () => {
  // The layered law ends the trade at C sqrt(2 g H drho rho_donor), C = 2/3 Cd A.
  // The rule-out works from bounds on the densities, so if a bound were too
  // tight the trade would stop below that.
  const { sim, conn } = torn();
  const tank = sim.state.flowNodes.get(conn.fromNodeId)!, room = sim.state.flowNodes.get(conn.toNodeId)!;
  const rhoT = drawCompositionAt(tank, conn.fromElevation, 0, conn.fromPhaseTolerance, conn.fromOpeningHeight).rho;
  const rhoR = drawCompositionAt(room, conn.toElevation, 0, conn.toPhaseTolerance, conn.toOpeningHeight).rho;
  assert(rhoT > rhoR, 'the tank should be the heavy end');
  for (const [dir, rhoDonor] of [[1, rhoT], [-1, rhoR]] as const) {
    let lo = 0, hi = 1e5;
    for (let i = 0; i < 100; i++) {
      conn.massFlowRate = dir * 0.5 * (lo + hi);
      if (pathExchange(sim.state, conn)) lo = 0.5 * (lo + hi); else hi = 0.5 * (lo + hi);
    }
    const law = (2 / 3) * conn.breakDischargeCoeff! * conn.flowArea
      * Math.sqrt(2 * 9.81 * TEAR_H * (rhoT - rhoR) * rhoDonor);
    console.log(`  net flow ${dir > 0 ? 'out' : 'in'}: the trade ends at ${lo.toFixed(4)} kg/s, the law says ${law.toFixed(4)}`);
    // Capillary retention takes ~0.01% off a 40 cm tear
    assertBetween(lo / law, 0.999, 1.00001, 'where the trade ends, against the law');
  }
});

// The tank torn right at its water line: water across the bottom part of the
// opening, air above it, air outside.
function tornAtSurface(wetShare: number) {
  const { sim, conn } = torn();
  const tnk = sim.state.flowNodes.get('tnk')!;
  conn.fromPhaseTolerance = 0;                // a flat surface, no slosh band
  let lo = 0, hi = 16;                        // raise the hole until that much of it is wet
  for (let i = 0; i < 60; i++) {
    conn.fromElevation = 0.5 * (lo + hi);
    const wet = drawCompositionAt(tnk, conn.fromElevation, 0, 0, TEAR_H).fLiquid;
    if (wet > wetShare) lo = conn.fromElevation; else hi = conn.fromElevation;
  }
  conn.massFlowRate = 0;
  return { sim, conn, tnk, bld: sim.state.flowNodes.get('bld')! };
}

/** The same opening cut into thin strips: net flow, and each way's, at a
 *  given pressure difference across its bottom edge. */
function strips(c: number, wet: number, rhoW: number, rhoAir: number, rhoOut: number, Cd: number) {
  const n = 20000, dz = TEAR_H / n, W = TEAR_A / TEAR_H;
  let d = c, out = 0, water = 0, back = 0;
  for (let i = 0; i < n; i++) {
    const inWater = (i + 0.5) / n < wet, rho = inWater ? rhoW : rhoAir;
    const mid = d - 9.81 * (rho - rhoOut) * dz / 2;
    if (mid > 0) { const q = Cd * W * dz * Math.sqrt(2 * mid / rho); out += q; if (inWater) water += q; }
    else back += Cd * W * dz * Math.sqrt(-2 * mid / rhoOut);
    d -= 9.81 * (rho - rhoOut) * dz;
  }
  return { out, water, back };
}

test('An opening the surface cuts across spills water off the bottom, not a blend', () => {
  for (const wetShare of [0.15, 0.5, 0.85]) {
    const { sim, conn, tnk, bld } = tornAtSurface(wetShare);
    conn.length = 1e-6;                       // a bare hole: no share of the Wallis duct limit
    const ex = pathExchange(sim.state, conn)!;
    assert(ex !== null, 'a half-covered hole should spill');
    const zone = (e: number) => drawCompositionAt(tnk, e, 0, 0, 0.001).rho;
    const rhoW = zone(1), rhoAir = zone(15.5);
    const rhoOut = drawCompositionAt(bld, conn.toElevation, 0, conn.toPhaseTolerance, TEAR_H).rho;
    const Cd = conn.breakDischargeCoeff!;
    let lo = -1e4, hi = 1e4;
    for (let i = 0; i < 80; i++) {
      const c = 0.5 * (lo + hi), q = strips(c, wetShare, rhoW, rhoAir, rhoOut, Cd);
      if (q.out < q.back) lo = c; else hi = c;
    }
    const brute = strips(hi, wetShare, rhoW, rhoAir, rhoOut, Cd);
    const spill = ex.heavy.massFlow * ex.heavy.draw.wLiquid;
    console.log(`  ${(wetShare * 100).toFixed(0)}% wet: ${spill.toFixed(1)} kg/s of water over the edge ` +
      `(strip by strip ${(brute.water * rhoW).toFixed(1)}), stream at ${ex.heavy.draw.rho.toFixed(0)} kg/m3`);
    assertBetween(spill / (brute.water * rhoW), 0.99, 1.01, 'water spilled, against the strip sum');
    assertBetween(ex.volumeFlow / brute.back, 0.99, 1.01, 'air returning, against the strip sum');
    assertBetween(ex.heavy.draw.rho * brute.out / (brute.water * rhoW + (brute.out - brute.water) * rhoAir),
      0.99, 1.01, 'density of what leaves, against the strip sum');
  }
});

test('What each leg is billed as fills exactly the volume it was sized at', () => {
  // The legs were once sized on the opening and priced by a draw that reached
  // past it: at the brim of a pool 0.3 m3/s of trade was billed as 25 m3/s of air.
  for (const wetShare of [0.05, 0.3, 0.6, 0.95]) {
    const { sim, conn } = tornAtSurface(wetShare);
    conn.fromPhaseTolerance = undefined;      // with the slosh band, so there is a froth layer too
    for (const w of [0, 0.05, -0.05, 2]) {
      conn.massFlowRate = w;
      const ex = pathExchange(sim.state, conn);
      if (!ex) continue;
      for (const leg of [ex.heavy, ex.light]) {
        const d = leg.draw;
        assertBetween(leg.massFlow / d.rho / ex.volumeFlow, 1 - 1e-9, 1 + 1e-9, 'leg volume over traded volume');
        assertBetween(d.wLiquid + d.wMixture + d.wVapor, 1 - 1e-9, 1 + 1e-9, 'mass shares');
        assertBetween(d.fLiquid + d.fMixture + d.fVapor, 1 - 1e-9, 1 + 1e-9, 'volume shares');
      }
    }
  }
});

test('Over a layered opening the early rule-out does not cut the trade short either', () => {
  for (const wetShare of [0.15, 0.85]) for (const dir of [1, -1]) {
    const { sim, conn, tnk, bld } = tornAtSurface(wetShare);
    const rhoW = drawCompositionAt(tnk, 1, 0, 0, 0.001).rho, rhoAir = drawCompositionAt(tnk, 15.5, 0, 0, 0.001).rho;
    const rhoOut = drawCompositionAt(bld, conn.toElevation, 0, conn.toPhaseTolerance, TEAR_H).rho;
    // The trade ends where the last strip stops running the other way
    const drop = 9.81 * (rhoW - rhoOut) * wetShare * TEAR_H + 9.81 * (rhoAir - rhoOut) * (1 - wetShare) * TEAR_H;
    const q = strips(dir > 0 ? Math.max(drop, 9.81 * (rhoW - rhoOut) * wetShare * TEAR_H) : 0,
      wetShare, rhoW, rhoAir, rhoOut, conn.breakDischargeCoeff!);
    const limit = dir > 0 ? q.out : q.back;
    // Just inside it, whatever mass flow that volume is at the draw's own density
    let lo = 0, hi = 1e4;
    for (let i = 0; i < 100; i++) {
      const w = 0.5 * (lo + hi);
      const rho = drawAtEnd(dir > 0 ? tnk : bld, conn, dir > 0, w).rho;
      if (w / rho < 0.97 * limit) lo = w; else hi = w;
    }
    conn.massFlowRate = dir * lo;
    console.log(`  ${(wetShare * 100).toFixed(0)}% wet, net ${dir > 0 ? 'out' : 'in'} ${lo.toFixed(2)} kg/s (97% of the limit): ` +
      `${pathExchange(sim.state, conn) ? 'still trades' : 'NO TRADE'}`);
    assert(pathExchange(sim.state, conn) !== null, 'the trade was cut short of its own limit');
  }
});

report('Exchange flow');
