// The helium Brayton plant as shipped: is it the closed gas turbine cycle its
// own temperatures say it should be, does its shaft survive losing the grid,
// and does it come back the same from a save.
//
// Run: npx tsx scripts/test-brayton-plant.ts
import * as fs from 'fs';
import { buildSimFromPlantJson, run, assertStateSane } from './lib/sim-harness';
import { applyElectricalCommand } from '../src/simulation/electrical';
import { writeSimulationStateToPlant } from '../src/simulation/resume';
import { expandTurbines } from '../src/simulation/operators/rate-operators';
import { compressorDuty } from '../src/simulation/operators/compressor';
import { getTurbineCondenserState } from '../src/simulation';
import type { PlantState, PlantComponent } from '../src/types';
import type { SimulationState } from '../src/simulation/types';

let failures = 0;
function check(ok: boolean, what: string): void {
  if (ok) console.log(`  ok   ${what}`);
  else { console.error(`  FAIL ${what}`); failures++; }
}
const load = () => JSON.parse(fs.readFileSync('src/presets/htgr-brayton.json', 'utf-8'));
const CP = 5193;   // helium, J/kg-K
const T = (s: SimulationState, id: string) => s.flowNodes.get(id)!.fluid.temperature;
const P = (s: SimulationState, id: string) => s.flowNodes.get(id)!.fluid.pressure;
const speed = (s: SimulationState) => s.electrical!.elements['gt-1'].speed!;

console.log('\n[1] At power on the grid');
const plantJson = load();
const sim = buildSimFromPlantJson(plantJson);
run(sim, 40, 0.5);
{
  const s = sim.state;
  const turbine = expandTurbines(s)[0].power, duty = compressorDuty(s, s.components.pumps.get('comp-1')!)!;
  const m = duty.massFlow, net = getTurbineCondenserState().turbinePower;
  console.log(`  turbine ${(turbine / 1e6).toFixed(0)} MW, compressor ${(duty.shaftPower / 1e6).toFixed(0)} MW, ` +
    `core ${(s.neutronics.power / 1e6).toFixed(0)} MW, ${m.toFixed(0)} kg/s`);
  check(Math.abs(net - (turbine - duty.shaftPower)) < 1e-3 * turbine, 'the generator gets the turbine less the compressor');
  check(Math.abs(m * CP * (T(s, 'pipe-hp') - T(s, 'pipe-suct')) / duty.shaftPower - 1) < 0.03, 'the compressor work is the heat the gas picked up');
  check(Math.abs(m * CP * (T(s, 'cb-1') - T(s, 'pipe-exh')) / turbine - 1) < 0.05, 'the turbine work is the heat the gas gave up');
  // Isentropic efficiencies, from the pressures and temperatures alone
  const PRt = P(s, 'pipe-hot') / P(s, 'gt-1'), PRc = P(s, 'pipe-hp') / P(s, 'comp-1');
  const etaT = turbine / (m * CP * T(s, 'pipe-hot') * (1 - Math.pow(PRt, -0.4)));
  const etaC = CP * T(s, 'comp-1') * (Math.pow(PRc, 0.4) - 1) * m / duty.shaftPower;
  check(etaT > 0.86 && etaT < 0.92, `turbine works at ${(100 * etaT).toFixed(0)}% of isentropic over ${PRt.toFixed(2)}:1`);
  check(etaC > 0.84 && etaC < 0.92, `compressor at ${(100 * etaC).toFixed(0)}% over ${PRc.toFixed(2)}:1`);
  // Counterflow with equal heat capacity rates recovers NTU/(1 + NTU) of the heat; one stirred volume a side could
  // do half at best, and lets neither stream leave past the other
  const hot = T(s, 'pipe-exh'), cold = T(s, 'pipe-hp');
  const tube = s.flowNodes.get('hx-1-tube')!.streamProfile!, shell = s.flowNodes.get('hx-1-shell')!.streamProfile!;
  const last = tube.length - 1, eff = (tube[last] - cold) / (hot - cold);
  check(eff > 0.8 && eff < 0.97, `recuperator recovers ${(100 * eff).toFixed(0)}% of what it could`);
  check(tube[last] > shell[0] + 100, `the cold gas leaves ${(tube[last] - shell[0]).toFixed(0)} K hotter than the hot gas does`);
  check(tube.every((t, k) => k === 0 || t > tube[k - 1]), 'and gets steadily hotter from the cold end to the hot one');
  check(!s.neutronics.scrammed, 'reactor not tripped');
  // Everything its graphite and steel make of the moisture is H2 and CO
  let helium = 0, moisture = 0;
  for (const n of s.flowNodes.values()) {
    const g = n.fluid.ncg;
    if (!g || g.He < 100) continue;
    helium += g.He;
    moisture += n.fluid.mass / 0.018015 + g.H2 + g.CO;
  }
  check(moisture / helium < 3e-6, `the helium is clean: ${(1e6 * moisture / helium).toFixed(1)} ppm of steam, H2 and CO`);
  assertStateSane(s);
}

console.log('\n[2] Saved and loaded');
{
  const plant = { ...plantJson, components: new Map<string, PlantComponent>(plantJson.components) } as unknown as PlantState;
  writeSimulationStateToPlant(sim.state, plant);
  const again = buildSimFromPlantJson(JSON.parse(JSON.stringify({ ...plant, components: [...plant.components] })));
  let worstT = 0, worstP = 0, worstSteam = 0;
  for (const [id, n] of sim.state.flowNodes) {
    if (n.isBoundary) continue;
    worstT = Math.max(worstT, Math.abs(again.state.flowNodes.get(id)!.fluid.temperature - n.fluid.temperature));
    worstP = Math.max(worstP, Math.abs(again.state.flowNodes.get(id)!.fluid.pressure / n.fluid.pressure - 1));
    worstSteam = Math.max(worstSteam, Math.abs(again.state.flowNodes.get(id)!.fluid.mass / n.fluid.mass - 1));
  }
  check(worstSteam < 0.02, `with the steam it had, however little (worst ${(100 * worstSteam).toFixed(2)}%)`);
  check(worstT < 1 && worstP < 0.01, `every part comes back as it was (worst ${worstT.toFixed(2)} K, ${(100 * worstP).toFixed(2)}% pressure)`);
}

/** The plant after `command` is given to `element` at full power. */
const upset = (data: any, element: string, command: 'offsite-lost' | 'open', seconds: number) => {
  const s = buildSimFromPlantJson(data);
  run(s, 2, 0.5);
  applyElectricalCommand(s.state, element, command);
  let top = 0, bypass = 0;
  run(s, seconds, 0.1, st => { top = Math.max(top, speed(st)); bypass = Math.max(bypass, st.components.valves.get('val-bypass-1')!.position); });
  return { s, top, bypass };
};
console.log('\n[3] The grid is lost at full power');
{
  const { s, top, bypass } = upset(load(), 'sy-1', 'offsite-lost', 20);
  check(s.state.electrical!.elements['gt-1'].turbineTripped === true && bypass === 1, 'the turbine trips, which opens its bypass');
  check(s.state.electrical!.loads['val-bypass-1'] === undefined, 'the governor works the bypass, which asks for no supply');
  check(top > 1.01 && top < 1.10 && speed(s.state) < 0.95, `the bypass catches the shaft at ${(100 * top).toFixed(1)}% and it coasts down`);
  check(s.state.components.pumps.get('comp-1')!.effectiveSpeed === speed(s.state), 'the compressor coasts down with it');
  check(s.state.neutronics.scrammed, `reactor tripped: ${s.state.neutronics.scramReason}`);
  assertStateSane(s.state);
}
console.log('\n[4] The generator breaker opens, with the grid still there');
{
  const { s, top, bypass } = upset(load(), 'gt-1', 'open', 30);
  check(top > 1.01 && top < 1.10 && bypass > 0.3, `the governor catches the shaft on its bypass at ${(100 * top).toFixed(1)}%`);
  check(!s.state.electrical!.elements['gt-1'].turbineTripped && Math.abs(speed(s.state) - 1) < 0.03,
    `and holds it, off line, at ${(100 * speed(s.state)).toFixed(1)}%`);
  check(!s.state.neutronics.scrammed, 'reactor not tripped');
  assertStateSane(s.state);
}
{
  const data = load();
  data.components.find(([id]: [string]) => id === 'gt-1')[1].speedGovernor = false;
  const { s, top } = upset(data, 'gt-1', 'open', 20);
  check(s.state.electrical!.elements['gt-1'].turbineTripped === true && top > 1.10, `with no governor it overspeeds to ${(100 * top).toFixed(1)}% and trips`);
  check(speed(s.state) < 0.95, 'then coasts down');
  assertStateSane(s.state);
}

if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log('\nAll Brayton plant checks passed');
