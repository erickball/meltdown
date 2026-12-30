// The gas turbine, the compressor and the sectioned exchanger, each against
// the textbook figure it has to reproduce.
//
// Run: npx tsx scripts/test-gas-turbine.ts
import { emptyGasComposition, isentropicGasTemperature, mixtureCp, totalMoles, totalMass as ncgTotalMass } from '../src/simulation/gas-properties';
import { turbineStream, streamIsentropicDrop, expandStream } from '../src/simulation/turbine-expansion';
import { compressorHead } from '../src/simulation/operators/compressor';
import { createFluidState } from '../src/simulation/operators';
import type { FlowNode, PumpState } from '../src/simulation/types';

let failures = 0;
function check(ok: boolean, what: string): void {
  if (ok) console.log(`  ok   ${what}`);
  else { console.error(`  FAIL ${what}`); failures++; }
}
const near = (a: number, b: number, rel: number) => Math.abs(a - b) <= rel * Math.abs(b);
const only = (species: 'He' | 'CO2', moles: number) => ({ ...emptyGasComposition(), [species]: moles });
const G = 9.81;

console.log('\n[1] Expansion of a gas');
{
  const perKg = only('He', 1 / 0.0040026), T1 = 1123, PR = 2.5;
  const cp = totalMoles(perKg) * mixtureCp(perKg, T1);
  const s = turbineStream(70e5, 0, 0, { moles: perKg, T: T1 });
  const T2s = T1 * Math.pow(PR, -0.4);
  check(near(isentropicGasTemperature(perKg, T1, 1 / PR), T2s, 1e-3), `helium 1123 K over ${PR}: isentropic exit ${T2s.toFixed(0)} K`);
  check(near(streamIsentropicDrop(s, 70e5 / PR), cp * (T1 - T2s), 2e-3), `drop ${(cp * (T1 - T2s) / 1e3).toFixed(0)} kJ/kg = cp (T1 - T2s)`);
  const { work, outlet: out } = expandStream(s, 70e5 / PR, 0.9);
  check(near(work, s.h - out.h, 1e-6) && near(work, 0.9 * cp * (T1 - T2s), 2e-3), 'a 90% machine takes 90% of it, all out of the gas');
  check(near(out.gas!.T, T1 - 0.9 * (T1 - T2s), 2e-3), `and leaves the gas at ${out.gas!.T.toFixed(0)} K`);
  // CO2: heat capacity varies, so the exact answer sits between constant-gamma ones
  const co2 = only('CO2', 1 / 0.04401), Tc = isentropicGasTemperature(co2, 900, 0.4);
  const gammaAt = (T: number) => { const c = mixtureCp(co2, T); return c / (c - 8.314); };
  const [a, b] = [900, 700].map(T => 900 * Math.pow(0.4, 1 - 1 / gammaAt(T)));
  check(Tc > Math.min(a, b) - 1 && Tc < Math.max(a, b) + 1, `CO2 900 K over 2.5: ${Tc.toFixed(0)} K, between constant-gamma ${b.toFixed(0)} and ${a.toFixed(0)}`);
}

console.log('\n[2] Compressor');
const casing = (gas: { He: number } | { CO2: number }, T: number): FlowNode => ({
  id: 'c', label: 'c', fluid: createFluidState(T, 700, 'vapor', 1, 10, gas), volume: 10,
  hydraulicDiameter: 1, flowArea: 1, elevation: 0,
} as unknown as FlowNode);
const rho = (n: FlowNode) => (n.fluid.mass + ncgTotalMass(n.fluid.ncg!)) / n.volume;
for (const [name, node, head] of [
  ['helium', casing({ He: 27 }, 303), 74600], ['CO2', casing({ CO2: 27 }, 330), 5000],
] as Array<[string, FlowNode, number]>) {
  const rated = rho(node);
  const c = { id: 'c', ratedFlow: 137, ratedHead: head, efficiency: 0.88, effectiveSpeed: 1, ratedInletDensity: rated } as PumpState;
  const at = compressorHead(c, node, rated, 137);
  check(near(at.work, G * head, 1e-9), `${name}: the rated point asks g x rated head, ${(at.work / 1e3).toFixed(0)} kJ/kg`);
  // The isentropic temperature rise for that pressure ratio is that work back
  const PR = 1 + at.dP / node.fluid.pressure;
  const T2s = isentropicGasTemperature(node.fluid.ncg!, node.fluid.temperature, PR);
  const cp = totalMoles(node.fluid.ncg!) * mixtureCp(node.fluid.ncg!, (node.fluid.temperature + T2s) / 2) / ncgTotalMass(node.fluid.ncg!);
  check(near(cp * (T2s - node.fluid.temperature), at.work, 0.03), `${name}: pressure ratio ${PR.toFixed(2)} takes that much isentropic work`);
  // Its curve is in volume flow: half the density at half the mass flow is the same point
  const half = compressorHead(c, node, rated / 2, 137 / 2);
  check(near(half.work, at.work, 1e-9), `${name}: thinner gas, same volume flow, same head`);
  const slow = compressorHead({ ...c, effectiveSpeed: 0.5 }, node, rated, 137 / 2);
  check(near(slow.work, at.work / 4, 1e-9), `${name}: half speed, a quarter of the head`);
  // The linearization the momentum equation uses has the curve's own slope
  const d = 0.01, up = compressorHead(c, node, rated, 137 + d).dP, down = compressorHead(c, node, rated, 137 - d).dP;
  check(near((up - down) / (2 * d), -2 * at.quad * 137, 1e-3), `${name}: the slope handed to the flow solve is the curve's own`);
}

if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log('\nAll gas turbine checks passed');
