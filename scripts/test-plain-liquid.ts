/**
 * Molten salt and lead (simulation/plain-liquid.ts): that each liquid's
 * properties agree with one another and with the tables they came from, and
 * that a pumped loop of it carries its heat.
 *
 *   npx tsx scripts/test-plain-liquid.ts
 */
import { assert, assertBetween, buildSim, report, run, test, totalMassAndEnergy } from './lib/sim-harness';
import { FLIBE, LEAD, LEAD_BISMUTH, NITRATE } from '../src/simulation/plain-liquid';
import { forcedNusselt } from '../src/simulation/plain-convection';
import { createFluidState } from '../src/simulation/operators/heat-transfer';
import type { Connection, PlantComponent } from '../src/types';

const ALL = [NITRATE, FLIBE, LEAD, LEAD_BISMUTH];
const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);

test('fits give the reference values', () => {
  // lbh15 2.1.0 (the OECD/NEA handbook) at 850 K; CoolProp's nitrate at 400 C
  near(LEAD.saturatedLiquidDensity(850), 10353.4, 1e-4, 'lead density');
  near(LEAD_BISMUTH.saturatedLiquidDensity(850), 9965.95, 1e-4, 'LBE density');
  near(NITRATE.saturatedLiquidDensity(673.15), 1835.6, 1e-4, 'nitrate density');
  near(NITRATE.liquidSpecificHeat(673.15), 1511.8, 1e-4, 'nitrate cp');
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

for (const c of ALL) {
  const span = [1.01, 1.2, 1.5].map(r => c.triplePoint * r);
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
  test(`${c.name}: a colder one than its freezing point stops`, () => {
    let said = '';
    try { c.calculateState(1, -5000, 1e-3); } catch (e) { said = (e as Error).message; }
    assert(/Freezing .* is not modelled/.test(said), said || 'went on');
  });
  test(`${c.name}: a pumped loop under argon`, () => {
    const T = c.triplePoint + 120, P = 3e5;
    const fluid = { temperature: 400, pressure: P, phase: 'liquid', quality: 0, flowRate: 0 };
    const line = (id: string, x: number, length: number): [string, PlantComponent] => [id, {
      id, type: 'pipe', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, thickness: 0.01, length, pressureRating: 200,
      fluid, ports: [{ id: `${id}-left`, position: { x: 0, y: 0 }, direction: 'both' }, { id: `${id}-right`, position: { x: length, y: 0 }, direction: 'both' }],
    } as unknown as PlantComponent];
    const join = (a: string, ap: string, b: string, bp: string): Connection => ({
      fromComponentId: a, fromPortId: `${a}-${ap}`, toComponentId: b, toPortId: `${b}-${bp}`, flowArea: 0.05, length: 1, fromElevation: 0.3, toElevation: 0.1,
    } as unknown as Connection);
    const sim = buildSim([
      ['tank', { id: 'tank', type: 'tank', label: 'tank', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: 2, height: 4, wallThickness: 0.05,
        pressureRating: 200, fillLevel: 0.6, initialNcg: { Ar: 3 }, fluid: { ...fluid, phase: 'two-phase', quality: 0.01 },
        ports: [{ id: 'tank-a', position: { x: -1, y: 1.5 }, direction: 'both' }, { id: 'tank-b', position: { x: 1, y: 1.5 }, direction: 'both' }] } as unknown as PlantComponent],
      line('p1', 3, 4), line('p2', 12, 6),
      ['pump', { id: 'pump', type: 'pump', label: 'pump', position: { x: 9, y: 0 }, rotation: 0, elevation: 0, diameter: 0.3, running: true, speed: 1,
        ratedFlow: 0.05 * c.densest, ratedHead: 10, pumpType: 'centrifugal', orientation: 'left-right', fluid,
        ports: [{ id: 'pump-inlet', position: { x: -0.3, y: 0 }, direction: 'in' }, { id: 'pump-outlet', position: { x: 0.3, y: 0 }, direction: 'out' }] } as unknown as PlantComponent],
    ], [join('tank', 'b', 'p1', 'left'), join('p1', 'right', 'pump', 'inlet'), join('pump', 'outlet', 'p2', 'left'), join('p2', 'right', 'tank', 'a')]);
    // (A plant cannot be given another liquid yet: change the one it was built with)
    for (const n of sim.state.flowNodes.values()) {
      if (n.isBoundary) continue;
      const full = n.id !== 'tank', liquid = createFluidState(T, P, 'liquid', 0, n.volume, undefined, c.id);
      n.fluid = full ? liquid : { ...createFluidState(T, c.saturationPressure(T), 'two-phase',
        0.4 * c.saturatedVaporDensity(T) / (0.6 * c.saturatedLiquidDensity(T)), n.volume, { Ar: P / 1e5 }, c.id) };
    }
    for (const t of sim.state.thermalNodes.values()) t.temperature = T;
    const tank = sim.state.flowNodes.get('tank')!;
    assertBetween(tank.fluid.mass / tank.volume / c.saturatedLiquidDensity(T), 0.55, 0.65, 'tank filling');
    const before = totalMassAndEnergy(sim.state);
    run(sim, 60, 0.5);
    const after = totalMassAndEnergy(sim.state), flow = Math.abs(sim.state.flowConnections.find(f => f.toNodeId === 'pump' || f.fromNodeId === 'pump')!.massFlowRate);
    assertBetween(flow / (0.05 * c.densest), 0.5, 3, 'share of the pump\'s rated flow');
    assert(Math.abs(after.mass / before.mass - 1) < 1e-9, `mass off by ${(after.mass / before.mass - 1).toExponential(1)}`);
    const m = sim.solver.getMetrics();
    assert(m.totalSteps < 400, `${m.totalSteps} steps, ${m.rejectedSteps} rejected`);
    for (const n of sim.state.flowNodes.values()) if (!n.isBoundary) assert(n.fluid.coolant === c.id, `${n.id} holds ${n.fluid.coolant}`);
  });
}

report('plain liquid');
