/**
 * A once-through boiler with molten salt round its tubes: how the salt wets
 * them, what it gives them, and what may be put in which side.
 *
 * Run: npx tsx scripts/test-salt-boiler.ts
 */
import { test, assert, assertBetween, report, buildSimFromFile, buildSimFromPlantJson } from './lib/sim-harness';
import { readFileSync } from 'node:fs';
import { coolantById } from '../src/simulation/coolant';
import { otsgGasFilmCoefficient, otsgGasMarch, otsgZoneTemps } from '../src/simulation/operators/otsg-operator';
import { drawAtEnd, drawGasTemperature, zoneWaterEnthalpy } from '../src/simulation/operators/connection-hydraulics';
import type { SimulationState, FlowNode } from '../src/simulation/types';

const PRESET = 'src/presets/htgr-salt.json', FLOW = 665, HOT = 823.15, SALT = coolantById('nitrate');

/** The plant's boiler with salt going through it, fresh from the factory. */
function boiler(flow = FLOW): { state: SimulationState; tube: FlowNode; shell: FlowNode } {
  const { state } = buildSimFromFile(PRESET);
  for (const c of state.flowConnections) {
    if (c.toNodeId === 'boiler-1-shell' || c.fromNodeId === 'boiler-1-shell') c.massFlowRate = flow;
  }
  return { state, tube: state.flowNodes.get('boiler-1-tube')!, shell: state.flowNodes.get('boiler-1-shell')! };
}
const march = (b: ReturnType<typeof boiler>, zones = otsgZoneTemps(b.state, b.tube)) =>
  otsgGasMarch(b.state, b.shell, zones, b.tube.otsg!.heatArea, 1);
const sum = (x: readonly number[]): number => x.reduce((a, b) => a + b, 0);

test('the salt cools from the steam end down, and gives the tubes what it loses', () => {
  const b = boiler(), m = march(b);
  for (let k = 1; k < m.TDraw.length; k++) assert(m.TDraw[k] > m.TDraw[k - 1], `no cooler at zone ${k} than above it`);
  // With the shell at the mean of its own profile there is nothing to settle
  for (let i = 0; i < 20; i++) b.shell.fluid.temperature = march(b).TTarget;
  const settled = march(b), lost = FLOW * SALT.liquidHeatPerDegree(b.shell.fluid.temperature) * (HOT - settled.TDraw[0]);
  assert(Math.abs(sum(settled.gasQ) / lost - 1) < 1e-4, `${(sum(settled.gasQ) / 1e6).toFixed(1)} MW given, ${(lost / 1e6).toFixed(1)} lost`);
  assertBetween(sum(settled.gasQ) / 1e6, 200, 300, 'MW');
});

test('its film is a bank of tubes in salt, by hand', () => {
  const b = boiler(), T = b.shell.fluid.temperature, bank = b.shell.shellBundle as { tubeOD: number; pitchRatio: number; faceArea: number };
  const mu = SALT.liquidViscosity(T), k = SALT.liquidThermalConductivity(T), Pr = mu * SALT.liquidSpecificHeat(T) / k;
  const l = Math.PI * bank.tubeOD / 2, psi = 1 - Math.PI / (4 * bank.pitchRatio), Re = FLOW * l / (bank.faceArea * psi * mu);
  // Gnielinski's own turbulent term, with the Prandtl number of a liquid
  const turbulent = 0.037 * Re ** 0.8 * Pr / (1 + 2.443 * Re ** -0.1 * (Pr ** (2 / 3) - 1)), laminar = 0.664 * Math.sqrt(Re) * Math.cbrt(Pr);
  const inLine = 1 + 0.7 * 0.7 / (psi ** 1.5 * 1.7 ** 2);
  const byHand = inLine * (0.3 + Math.hypot(laminar, turbulent)) * k / l, h = otsgGasFilmCoefficient(b.shell, b.state, T);
  assert(Math.abs(h / byHand - 1) < 0.1, `${h.toFixed(0)} W/m2-K against ${byHand.toFixed(0)}`);
});

test('standing salt still heats the tubes, and nothing steps as the flow stops', () => {
  const zones = new Array(40).fill(600), at = (flow: number) => sum(march(boiler(flow), zones).gasQ);
  const still = at(0), trickle = at(1e-3);
  assert(still > 1e6, `${still} W from standing salt`);
  assert(Math.abs(trickle / still - 1) < 0.01, `${still} W still, ${trickle} at a gram a second`);
});

test('salt that trails its tubes as they warm does not chill their cold end', () => {
  // The steam end is hot already, and the salt as a whole is still 40 K short of what that will make it
  const b = boiler(), N = otsgZoneTemps(b.state, b.tube).length, zones = Array.from({ length: N }, (_, k) => k < N / 2 ? 610 : 610 + 400 * (k / N - 0.5));
  b.shell.fluid.temperature = march(b, zones).TTarget;
  const settled = march(b, zones).gasQ;
  b.shell.fluid.temperature -= 40;
  const behind = march(b, zones).gasQ;
  assert(sum(behind) < sum(settled) - 1e6, 'salt colder than it should be takes no heat from the tubes');
  behind.forEach((q, k) => assert(zones[k] > 610 || q > -1e3, `zone ${k}, as cold as anything there, loses ${(-q / 1e3).toFixed(0)} kW`));
});

test('a shell half empty has bare tubes at the top', () => {
  const b = boiler(0), N = otsgZoneTemps(b.state, b.tube).length, zones = new Array(N).fill(600), f = b.shell.fluid;
  // Hotter salt in the pipe above would trade places with the full shell's, and not reach the half-empty one
  for (const c of b.state.flowConnections) {
    if (c.fromNodeId !== b.shell.id && c.toNodeId !== b.shell.id) continue;
    const n = b.state.flowNodes.get(c.fromNodeId === b.shell.id ? c.toNodeId : c.fromNodeId)!;
    Object.assign(n.fluid, { temperature: f.temperature, mass: n.volume * f.mass / b.shell.volume });
  }
  const full = march(b, zones).gasQ;
  Object.assign(f, { phase: 'two-phase', quality: 1e-9, mass: 0.5 * b.shell.volume * SALT.saturatedLiquidDensity(f.temperature),
    ncg: { ...Object.fromEntries(Object.keys(boiler(0).state.flowNodes.get('bui-1')!.fluid.ncg!).map(s => [s, 0])), N2: 300 } });
  const half = march(b, zones).gasQ;
  assert(Math.abs(half[0] / full[0] - 1) < 0.001, `the bottom gets ${half[0]} W, ${full[0]} when full`);
  assert(half[N - 1] < 0.1 * full[N - 1] && half[N - 1] > 0, `the top gets ${half[N - 1]} W, ${full[N - 1]} when full`);
});

test('each line draws the salt that stands at its own end', () => {
  const b = boiler();
  b.shell.shellGasProfile = { ...march(b) };
  const out = b.state.flowConnections.find(c => c.fromNodeId === 'boiler-1-shell')!, draw = drawAtEnd(b.shell, out, true, FLOW);
  assert(Math.abs(drawGasTemperature(b.shell, draw) - march(b).TDraw[0]) < 1e-6, 'the outlet is not at the cold end');
  const mean = zoneWaterEnthalpy(b.shell, 'liquid'), here = zoneWaterEnthalpy(b.shell, 'liquid', draw);
  const off = b.shell.fluid.temperature - march(b).TDraw[0];
  assert(Math.abs((mean - here) / (off * 1500) - 1) < 0.05, `${mean - here} J/kg for ${off} K`);
});

test('water goes inside the tubes and the salt outside, and not the other way', () => {
  const plant = (change: (hx: Record<string, unknown>) => void): string => {
    const json = JSON.parse(readFileSync(PRESET, 'utf8'));
    change(json.components.find(([id]: [string]) => id === 'boiler-1')[1]);
    try { buildSimFromPlantJson(json); return ''; } catch (e) { return (e as Error).message; }
  };
  const salt = { temperature: 700, pressure: 1.3e5, phase: 'liquid', quality: 0, flowRate: 0, coolant: 'nitrate' };
  assert(/in its tubes/.test(plant(hx => { hx.tubeFluid = hx.primaryFluid = salt; })), 'salt was let into the tubes');
  assert(plant(() => {}) === '', 'the plant as it is was refused');
});

report('Salt boiler');
