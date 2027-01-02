/**
 * Molten salt, lead and sodium (simulation/plain-liquid.ts): that each liquid's
 * properties agree with one another and with the tables they came from, and
 * that a pumped loop of it carries its heat.
 *
 *   npx tsx scripts/test-plain-liquid.ts
 */
import { assert, assertBetween, buildSim, buildSimFromFile, flowRate, report, run, test, totalMassAndEnergy, type Sim } from './lib/sim-harness';
import { FLIBE, LEAD, LEAD_BISMUTH, NAK, NITRATE, SODIUM } from '../src/simulation/plain-liquid';
import { forcedNusselt } from '../src/simulation/plain-convection';
import { drawViscosity, type DrawComposition } from '../src/simulation/operators/connection-hydraulics';
import { criticalFlow } from '../src/simulation/critical-flow';
import { PressureSolver } from '../src/simulation/operators/pressure-solver';
import type { Coolant } from '../src/simulation/coolant';
import type { FlowNode } from '../src/simulation/types';
import type { Connection, PlantComponent } from '../src/types';

const ALL = [NITRATE, FLIBE, LEAD, LEAD_BISMUTH, SODIUM, NAK];
const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);

test('fits give the reference values', () => {
  // lbh15 2.1.0 (the OECD/NEA handbook) at 850 K; CoolProp's nitrate at 400 C
  near(LEAD.saturatedLiquidDensity(850), 10353.4, 1e-4, 'lead density');
  near(LEAD_BISMUTH.saturatedLiquidDensity(850), 9965.95, 1e-4, 'LBE density');
  near(NITRATE.saturatedLiquidDensity(673.15), 1835.6, 1e-4, 'nitrate density');
  near(NITRATE.liquidSpecificHeat(673.15), 1511.8, 1e-4, 'nitrate cp');
});

test('sodium and NaK against their tables', () => {
  // ANL/RE-95/2: T, kg/m3, J/kg-K, Pa, latent kJ/kg and kg/m3 of the vapour
  for (const [T, rho, cp, P, L, vapour] of [[500, 897, 1334, 0.0899, 4435, 5.03e-7], [800, 828, 1260, 941, 4197, 3.43e-3], [1000, 781, 1252, 19950, 4025, 0.0603],
    [1200, 732, 1279, 150400, 3838, 0.394], [1400, 680, 1340, 629800, 3633, 1.48]]) {
    near(SODIUM.saturatedLiquidDensity(T), rho, 0.01, `density at ${T} K`); near(SODIUM.liquidSpecificHeat(T), cp, 0.01, `cp at ${T} K`);
    if (T < 800) continue;
    near(SODIUM.saturationPressure(T), P, 0.05, `vapour pressure at ${T} K`); near(SODIUM.heatOfVaporization(T), L * 1e3, 0.08, `latent heat at ${T} K`);
    near(SODIUM.saturatedVaporDensity(T), vapour, 0.12, `vapour density at ${T} K`);
  }
  near(SODIUM.saturationTemperature(101325), 1154.7, 1e-3, 'boils');
  near(SODIUM.saturatedLiquidEnergy(1000) - SODIUM.saturatedLiquidEnergy(600), 506e3, 5e-3, 'heat from 600 to 1000 K');
  near(SODIUM.liquidThermalConductivity(823), 62, 0.01, 'k'); near(SODIUM.liquidViscosity(823), 2.25e-4, 0.03, 'viscosity');
  // The handbook, at 100 and 550 C
  for (const [t, rho, k, mu, sound] of [[100, 855.6, 23.2, 5.333e-4, 1998], [550, 749.5, 26.1, 1.816e-4, 1759]]) {
    near(NAK.saturatedLiquidDensity(t + 273.15), rho, 0.01, 'NaK density'); near(NAK.liquidThermalConductivity(t + 273.15), k, 0.01, 'NaK k');
    near(NAK.liquidViscosity(t + 273.15), mu, 0.02, 'NaK viscosity'); near(NAK.bulkModulus(t), rho * sound ** 2, 0.02, 'NaK stiffness');
  }
  near(NAK.saturationTemperature(101325), 1058, 2e-3, 'NaK boils');
});

test('heat to boiling sodium', () => {
  const at = (bar: number, over: number): { wettedFraction: number; h_phaseChange: number } => {
    const Ts = SODIUM.saturationTemperature(bar * 1e5); return SODIUM.boils!(Ts, bar * 1e5, Ts + over, 0.01);
  };
  // Measured on nickel (OSTI 4657589): 122,000 Btu/h-ft2 at 10 F over and 400 mm Hg, 152,500 at 60 F and 66 mm
  assertBetween(at(0.533, 5.6).h_phaseChange * 5.6, 2e5, 8e5, 'W/m2 at 0.53 bar'); assertBetween(at(0.088, 33).h_phaseChange * 33, 2e5, 1e6, 'W/m2 at 0.09 bar');
  // Noyes's burnout at one atmosphere, 1.9e6 Btu/h-ft2
  let most = 0, last = 0;
  for (let over = 1; over < 1000; over *= 1.02) {
    const { wettedFraction, h_phaseChange } = at(1.01325, over), q = h_phaseChange * over;
    assert(q > 0 && (last === 0 || Math.abs(Math.log(q / last)) < 0.25), `a step at ${over.toFixed(0)} K over: ${last} to ${q}`);
    assert(over < 600 || wettedFraction === 0, 'still wet'); most = Math.max(most, q); last = q;
  }
  near(most, 5.99e6, 0.03, 'burnout'); assert(last < 3e5 && last < 0.05 * most, `${last} W/m2 through the film`);
});

test('sodium boils on a heater a few degrees past its boiling point', () => {
  const sim = buildSim([['t', { id: 't', type: 'tank', label: 't', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: 2, height: 4, wallThickness: 0.05,
    pressureRating: 200, fillLevel: 0.5, fluid: { temperature: 1150, pressure: 1.05e5, phase: 'liquid', quality: 0, flowRate: 0, coolant: 'sodium' },
    ports: [] } as unknown as PlantComponent]], []);
  const s = sim.state, n = (): FlowNode => sim.state.flowNodes.get('t')!;
  s.thermalNodes.clear(); s.thermalConnections = []; s.convectionConnections = [];
  s.thermalNodes.set('heater', { id: 'heater', label: 'heater', temperature: 1110, mass: 200, specificHeat: 500, thermalConductivity: 20, characteristicLength: 0.01,
    surfaceArea: 10, heatGeneration: 2e6, maxTemperature: 3000 } as never);
  s.convectionConnections.push({ id: 'h', thermalNodeId: 'heater', flowNodeId: 't', surfaceArea: 10 } as never);
  const gas = (): number => 1 - n().fluid.mass * (1 - n().fluid.quality) / SODIUM.saturatedLiquidDensity(n().fluid.temperature) / n().volume;
  run(sim, 60, 0.5);
  const a = { U: n().fluid.internalEnergy, x: n().fluid.quality, T: n().fluid.temperature };
  run(sim, 150, 0.5);
  const f = n().fluid, boiled = f.mass * (f.quality - a.x);
  near(f.internalEnergy - a.U, 3e8, 0.02, 'J from the heater');
  assert(boiled > 0.5 && f.pressure > SODIUM.saturationPressure(f.temperature), `${boiled.toFixed(2)} kg boiled`);
  // (its face, which is 50 K cooler than its middle: 200 kW/m2 through 5 mm of steel)
  assertBetween(sim.state.thermalNodes.get('heater')!.temperature - 50 - SODIUM.saturationTemperature(f.pressure), -20, 30, 'K the heater is past boiling');
  console.log(`  ${f.temperature.toFixed(0)} K, ${(f.pressure / 1e5).toFixed(2)} bar, ${boiled.toFixed(1)} kg boiled, ${(100 * gas()).toFixed(0)}% gas`);
});

test('heat to metals and salts by their own laws', () => {
  // By hand: Pe 750; Re 10,000 and Pr 5 with f = 0.0308; still and slow
  near(forcedNusselt(5e4, 0.015), 9.99, 2e-3, 'lead');
  near(forcedNusselt(1e4, 5), 68.8, 5e-3, 'salt');
  near(forcedNusselt(500, 12), 3.66, 1e-9, 'laminar salt');
  let last = 0;
  for (let Re = 1000; Re < 1e5; Re *= 1.001) {
    const Nu = forcedNusselt(Re, 12);
    assert(Nu >= last && (last === 0 || Nu - last < 0.03 * Nu), `a step at Re ${Re.toFixed(0)}: ${last} to ${Nu}`);
    last = Nu;
  }
});

const line = (id: string, x: number, length: number, coolant: string | undefined, T: number): [string, PlantComponent] => [id, {
  id, type: 'pipe', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, thickness: 0.01, length, pressureRating: 200,
  fluid: { temperature: T, pressure: 3e5, phase: 'liquid', quality: 0, flowRate: 0, coolant },
  ports: [{ id: `${id}-left`, position: { x: 0, y: 0 }, direction: 'both' }, { id: `${id}-right`, position: { x: length, y: 0 }, direction: 'both' }],
} as unknown as PlantComponent];

/** A tank 60% full under 3 bar of argon, and a pump taking its liquid round:
 *  through the exchanger, if `more` holds one. */
function loop(c: Coolant, T: number, more: [string, PlantComponent][] = [], joins: [string, string][] = [],
  also: { running?: boolean; traceHeating?: number } = {}): Sim {
  const fluid = { temperature: T, pressure: 3e5, phase: 'liquid', quality: 0, flowRate: 0, coolant: c.id };
  const join = ([a, b]: [string, string]): Connection => ({
    fromComponentId: a.split('-')[0], fromPortId: a, toComponentId: b.split('-')[0], toPortId: b, flowArea: 0.05, length: 1, fromElevation: 0.3, toElevation: 0.1,
  } as unknown as Connection);
  const back: [string, string][] = more[0]?.[0] === 'hx' ? [['p2-right', 'hx-tube-1'], ['hx-tube-2', 'tank-a']] : [['p2-right', 'tank-a']];
  const parts: [string, PlantComponent][] = [
    ['tank', { id: 'tank', type: 'tank', label: 'tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: 2, height: 4, wallThickness: 0.05,
      pressureRating: 200, fillLevel: 0.6, fluid,
      ports: [{ id: 'tank-a', position: { x: -1, y: 1.5 }, direction: 'both' }, { id: 'tank-b', position: { x: 1, y: 1.5 }, direction: 'both' }] } as unknown as PlantComponent],
    line('p1', 3, 4, c.id, T), line('p2', 12, 6, c.id, T),
    ['pump', { id: 'pump', type: 'pump', label: 'pump', position: { x: 9, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, running: true, speed: 1,
      ratedFlow: 0.05 * c.densest, ratedHead: 10, pumpType: 'centrifugal', orientation: 'left-right', fluid,
      ports: [{ id: 'pump-inlet', position: { x: -0.3, y: 0 }, direction: 'in' }, { id: 'pump-outlet', position: { x: 0.3, y: 0 }, direction: 'out' }] } as unknown as PlantComponent],
    ...more,
  ];
  for (const [id, part] of parts) Object.assign(part, { traceHeating: also.traceHeating, ...(id === 'pump' && also.running === false ? { running: false } : {}) });
  return buildSim(parts, [...[['tank-b', 'p1-left'], ['p1-right', 'pump-inlet'], ['pump-outlet', 'p2-left']] as [string, string][], ...back, ...joins].map(join));
}

for (const c of ALL) {
  const span = [0.8, 1.01, 1.2, 1.5].map(r => c.freezes * r);
  test(`${c.name}: pressure, volume, temperature and energy are one surface`, () => {
    for (const T of span) {
      const u = c.saturatedLiquidEnergy(T), v = 1 / c.saturatedLiquidDensity(T);
      near(c.liquidSaturationTemperature(u), T, 1e-9, 'T(u)');
      // No step across the line between full and part full
      const full = c.calculateState(1, u, v * (1 - 1e-9)), part = c.calculateState(1, u, v * (1 + 1e-9));
      assert(full.phase === 'liquid' && part.phase === 'two-phase', `${T} K: ${full.phase} and ${part.phase}`);
      assertBetween(full.pressure - part.pressure, 0, 2e-9 * c.bulkModulus(T - 273.15) * 1.01, 'pressure step');
      near(part.temperature, T, 1e-6, 'temperature');
      // The pressure solve's slopes are the surface's own
      const at = c.liquidAt(T, 2e7), V = 1 / at.density, h = 1e-5;
      const P = (du: number, dv: number): number => c.calculateState(1, at.specificEnergy + du, V * (1 + dv)).pressure;
      near(P(0, 0), 2e7, 1e-3, 'pressure of liquidAt'); near(c.calculateState(1, at.specificEnergy, V).temperature, T, 1e-4, 'its temperature');
      const s = c.liquidSlopes(at.specificEnergy, V);
      near(s.stiffness, -(P(0, h) - P(0, -h)) / (2 * h), 5e-3, 'stiffness'); near(s.dPdu, (P(50, 0) - P(-50, 0)) / 100, 2e-2, 'dP/du');
      // A mostly empty tank, and vapour alone
      const gone = c.calculateState(1, u, 50 * v);
      near(gone.pressure, c.saturationPressure(gone.temperature), 1e-9, 'pressure in an emptying tank');
      const vg = 1 / c.saturatedVaporDensity(T), dry = c.calculateState(1, c.saturatedVaporEnergy(T) * (1 + 1e-9), vg);
      assert(dry.phase === 'vapor', 'dry'); near(dry.pressure, c.saturationPressure(T), 1e-5, 'dry pressure');
      const wet = c.calculateState(1, 0.5 * (u + c.saturatedVaporEnergy(T)), 0.5 * (v + vg));
      assert(Math.abs(wet.temperature / T - 1) < 1e-7, `half boiled ${wet.temperature} for ${T}`); near(wet.quality, 0.5, 1e-5, 'half boiled');
    }
  });
  test(`${c.name}: freezes through one surface, and gives up its heat of fusion doing it`, () => {
    const T0 = c.freezes, v = 1.3 / c.saturatedLiquidDensity(T0);
    let last = c.calculateState(1, c.saturatedLiquidEnergy(T0 + 20), v), mu = 0;
    for (let u = last.specificEnergy; u > c.saturatedLiquidEnergy(T0 - 60); u -= 200) {
      const s = c.calculateState(1, u, v), stiff = c.liquidViscosity(s.temperature);
      assert(s.temperature < last.temperature + 1e-9 && last.temperature - s.temperature < 2, `${last.temperature} to ${s.temperature} K in 200 J/kg`);
      near(c.saturatedLiquidEnergy(s.temperature) + s.quality * c.latentInternalEnergy(s.temperature), u, 1e-6, 'energy of T(u)');
      const h = 1e-4, slope = (c.saturatedLiquidEnergy(s.temperature + h) - c.saturatedLiquidEnergy(s.temperature - h)) / (2 * h);
      near(c.liquidHeatPerDegree(s.temperature), slope, 1e-3, 'heat per degree');
      assert(stiff >= mu, 'ran easier as it set'); mu = stiff; last = s;
    }
    assert(c.solidFraction(T0) === 0 && c.solidFraction(last.temperature) === 1, 'not all set');
    assert(c.liquidViscosity(last.temperature) > 1e8 * c.liquidViscosity(T0), 'the solid runs');
    // Squeezed while it sets, as in a full pipe
    const T = 0.5 * (T0 + T0 - 2), at = c.liquidAt(T, 2e7), V = 1 / at.density, s = c.liquidSlopes(at.specificEnergy, V);
    const P = (du: number): number => c.calculateState(1, at.specificEnergy + du, V).pressure;
    near(s.dPdu, (P(20) - P(-20)) / 40, 5e-2, 'dP/du while setting');
  });
  test(`${c.name}: a pumped loop under argon`, () => {
    const sim = loop(c, c.freezes + 120);
    const tank = sim.state.flowNodes.get('tank')!;
    assertBetween(tank.fluid.mass / tank.volume / c.saturatedLiquidDensity(tank.fluid.temperature), 0.55, 0.65, 'tank filling');
    near(tank.fluid.pressure, 3e5, 1e-3, 'argon over it');
    const before = totalMassAndEnergy(sim.state);
    run(sim, 60, 0.5);
    const after = totalMassAndEnergy(sim.state);
    assertBetween(flowRate(sim.state, 'p1', 'pump') / (0.05 * c.densest), 0.5, 3, 'share of the pump\'s rated flow');
    assert(Math.abs(after.mass / before.mass - 1) < 1e-9, `mass off by ${(after.mass / before.mass - 1).toExponential(1)}`);
    const m = sim.solver.getMetrics();
    assert(m.totalSteps < 400, `${m.totalSteps} steps, ${m.rejectedSteps} rejected`);
    for (const n of sim.state.flowNodes.values()) if (!n.isBoundary) assert(n.fluid.coolant === c.id, `${n.id} holds ${n.fluid.coolant}`);
  });
}

test('a pipe that freezes stops its loop, says so, and runs again when melted', () => {
  const sim = loop(LEAD, LEAD.freezes + 15), flow = (): number => Math.abs(flowRate(sim.state, 'p1', 'pump')), said: string[] = [];
  const p2 = (): FlowNode => sim.state.flowNodes.get('p2')!;
  const go = (seconds: number, heat: (T: number) => number): void => {
    for (let t = 0; t < seconds; t += 0.5) {
      p2().fluid.internalEnergy += 0.5 * heat(p2().fluid.temperature);
      sim.state = sim.solver.advance(sim.state, 0.5).state;
      said.push(...(sim.state.pendingEvents ?? []).filter(e => e.type === 'liquid-limit').map(e => e.message));
      sim.state.pendingEvents = [];
    }
  };
  go(10, () => 0); const before = flow(), mass = totalMassAndEnergy(sim.state).mass;
  go(430, T => -13e3 * (T - 300));
  assert(before > 500 && flow() < 2e-3 * before, `${before.toFixed(0)} kg/s, and ${flow().toFixed(2)} once frozen`);
  go(200, () => 1e6);
  near(flow(), before, 0.05, 'flow once melted');
  near(totalMassAndEnergy(sim.state).mass, mass, 1e-9, 'lead');
  assert(said.some(m => /p2: lead is freezing/.test(m)) && said.some(m => /p2: the lead has frozen/.test(m)), said.join(' | '));
  const m = sim.solver.getMetrics();
  assert(m.totalSteps < 1600, `${m.totalSteps} steps`);
});

test('a crust in a pipe of gas does not stop the gas', () => {
  const sim = loop(NITRATE, NITRATE.freezes - 40), p1 = sim.state.flowNodes.get('p1')!, f = p1.fluid, full = f.mass;
  const mu = (share: number): number => {
    Object.assign(f, { phase: 'two-phase', quality: 0, mass: share * full });
    return drawViscosity(p1, { wLiquid: 0, wMixture: 1, wVapor: 0, rho: 1 } as DrawComposition);
  };
  assert(mu(0.05) < 2 * NITRATE.liquidViscosity(NITRATE.freezes) && mu(0.9) > 1e3, `${mu(0.05)} Pa s with a crust, ${mu(0.9)} nearly full`);
});

test('a loop standing idle freezes in hours, and trace heating holds it', () => {
  const idle = (kW: number, powered: boolean): number[] => {
    const sim = loop(NITRATE, NITRATE.freezes + 20, [], [], { running: false, traceHeating: kW });
    for (const n of sim.state.flowNodes.values()) if (n.traceHeating) n.heaterPowered = powered;
    run(sim, 3 * 3600, 5);
    return ['tank', 'p1', 'pump', 'p2'].map(id => sim.state.flowNodes.get(id)!.fluid.temperature - NITRATE.freezes);
  };
  const cold = idle(0, true), held = idle(60, true), dead = idle(60, false);
  assert(Math.min(...cold) < -2, `left alone: ${cold.map(T => T.toFixed(1))}`);
  for (const T of held) assertBetween(T, 24, 60, `held: ${held.map(x => x.toFixed(1))}`);
  for (let i = 0; i < 4; i++) near(dead[i] + 100, cold[i] + 100, 1e-6, 'without power');
});

test('near freezing nothing in a full pipe chokes it', () => {
  for (const c of ALL) for (let T = c.freezes; T < c.freezes + 60; T += 0.37) {
    const rho = c.saturatedLiquidDensity(T);
    near(criticalFlow({ coolant: c, T, P: 3e5, P0: 3e5, rho, water: 1, gas: 0, gasMolesPerKg: 0, gasCp: 0, gamma: 5 / 3 }).G,
      Math.sqrt(2 * 3e5 * rho), 1e-6, `${c.name} at ${T.toFixed(1)} K`);
  }
});

const stops = (f: () => void, about: RegExp): void => {
  let said = '';
  try { f(); } catch (e) { said = (e as Error).message; }
  assert(about.test(said), said ? `said "${said}"` : 'went on');
};

test('hot nitrate boils water through the tubes of an exchanger', () => {
  const T = 800, sim = loop(NITRATE, T, [['hx', {
    id: 'hx', type: 'heatExchanger', label: 'hx', position: { x: 20, y: 0 }, rotation: 0, elevation: 0, width: 1.5, height: 6, hxType: 'straight',
    tubeCount: 300, tubeOD: 0.025, tubePressureRating: 100, shellPressureRating: 100, orientation: 'vertical',
    primaryFluid: { temperature: T, pressure: 3e5, phase: 'liquid', flowRate: 0, coolant: 'nitrate' },
    secondaryFluid: { temperature: 523, pressure: 4e6, phase: 'two-phase', quality: 0.01, flowRate: 0 },
    ports: [{ id: 'hx-tube-1', position: { x: 0, y: 3 }, direction: 'both' }, { id: 'hx-tube-2', position: { x: 0, y: -3 }, direction: 'both' }],
  } as unknown as PlantComponent]]);
  const salt = sim.state.flowNodes.get('hx-tube')!, water = sim.state.flowNodes.get('hx-shell')!;
  const held = (): [number, number] => [['tank', 'p1', 'p2', 'pump', 'hx-tube'].reduce((a, id) => a + sim.state.flowNodes.get(id)!.fluid.internalEnergy, 0),
    sim.state.flowNodes.get('hx-shell')!.fluid.internalEnergy];
  assert(salt.fluid.coolant === 'nitrate' && water.fluid.coolant === undefined, `tubes hold ${salt.fluid.coolant}, shell ${water.fluid.coolant}`);
  const P = water.fluid.pressure; run(sim, 5, 0.25);
  const a = held(); run(sim, 20, 0.25); const b = held();
  const gave = (a[0] - b[0]) / 20, took = (b[1] - a[1]) / 20;
  assert(took > 1e6, `${(took / 1e6).toFixed(2)} MW into the water`);
  // (the rest is the metal, still cooling, and the room)
  near(took, gave, 0.15, 'heat into the water against heat out of the salt');
  assert(sim.state.flowNodes.get('hx-shell')!.fluid.pressure > P * 1.05, 'the boiler stayed at its pressure');
});

test('a salt line opening into the air leaves its salt on the ground', () => {
  const sim = loop(NITRATE, 600);
  const leak = { ...sim.state.flowConnections.find(f => f.fromNodeId === 'pump')!, id: 'leak', toNodeId: 'atmosphere' };
  sim.state.flowConnections.push(leak);
  const held = totalMassAndEnergy(sim.state).mass;
  run(sim, 1, 0.1);
  const bed = sim.state.spills!.get('nitrate-on-atmosphere')!;
  near(bed.mass, held - totalMassAndEnergy(sim.state).mass, 1e-6, 'kg on the ground');
  assert(bed.mass > 50, `${bed.mass} kg`);
});

test('plants that cannot be are refused, with the reason', () => {
  stops(() => loop(NITRATE, 150), /nitrate salt .*-73/);
  const joined = (more: [string, PlantComponent][], join: [string, string][]): void => { loop(NITRATE, 600, more, join); };
  stops(() => joined([line('w', 20, 4, undefined, 400)], [['tank-a', 'w-left']]), /A circuit has one liquid/);
  stops(() => joined([['v', { id: 'v', type: 'condenser', label: 'v', position: { x: 30, y: 0 }, fluid: { coolant: 'lead' } } as unknown as PlantComponent]], []), /condenser is only modelled with water/);
});

test('a few picograms of salt in a pipe of nitrogen still answer for their pressure', () => {
  // As htgr-salt had it after two minutes: less liquid than rounding leaves of
  // two cubic metres, a curve of 0/0, and the run over
  const node = buildSimFromFile('src/presets/htgr-salt.json').state.flowNodes.get('pipe-cover-gas')!;
  node.fluid = { ...node.fluid, phase: 'two-phase', quality: 0.29, mass: 1.653335003132274e-11,
    internalEnergy: 664893.5908381226, temperature: 644.0897097613325, pressure: 130139.72 };
  node.fluid.ncg!.N2 = 49.12786456605633;
  const curve = (new PressureSolver() as unknown as {
    fillingCurve(n: FlowNode, heated: boolean): { full: number; swelling: number; at(dm: number): { slope: number; rise: number } };
  }).fillingCurve(node, true);
  const { slope, rise } = curve.at(1e-12);
  assert(slope > 0 && isFinite(slope) && rise >= 0 && isFinite(curve.full) && isFinite(curve.swelling),
    `slope ${slope}, rise ${rise}, full ${curve.full}, swelling ${curve.swelling}`);
});

report('plain liquid');
