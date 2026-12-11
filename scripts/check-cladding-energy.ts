/**
 * Energy conservation across the cladding/coolant boundary in Zircaloy
 * oxidation.
 *
 *   npx tsx scripts/check-cladding-energy.ts [preset.json]
 *
 * The reaction moves sensible energy in both directions as well as releasing
 * chemical energy (see the comments around the oxidation bookkeeping in
 * rate-operators.ts). The books must close on the chemical release ALONE:
 *
 *   coolant dEnergy + clad dT*C  ==  Q_rxn
 *
 * Unlike graphite there is no third stream: the oxide forms in place and the
 * metal keeps its mass, so nothing leaves the solid carrying sensible energy
 * that the integrator would discard.
 *
 * If this drifts, either the hydrogen is no longer being born at the metal's
 * temperature, or the consumed steam and oxygen are being left behind to warm
 * a gas space they are no longer in - which shows up as cladding that runs
 * hot while the steam around it runs cold.
 */

import { buildSimFromFile } from './lib/sim-harness';
import {
  CladdingOxidationRateOperator,
  nodeHeatCapacity,
} from '../src/simulation/operators/rate-operators';
import { createGasComposition } from '../src/simulation/gas-properties';
import {
  STEAM_REACTION_ENTHALPY,
  AIR_REACTION_ENTHALPY,
} from '../src/simulation/operators/rate-operators';

const presetPath = process.argv[2] ?? 'src/presets/pwr.json';
const sim = buildSimFromFile(presetPath);
const state = sim.state;

const cladNodes = [...state.thermalNodes.values()].filter(n => n.oxidation);
if (cladNodes.length === 0) {
  throw new Error(
    `[check-cladding-energy] no cladding nodes in ${presetPath} - this test ` +
    `needs a preset with Zircaloy cladding, or it is silently checking nothing`);
}
console.log(`\nCladding nodes: ${cladNodes.map(n => n.id).join(', ')}`);

const operator = new CladdingOxidationRateOperator();

// Atmospheres over the cladding. Steam-only drives the Baker-Just reaction;
// air drives the Benjamin reaction; the mix runs both at once, which is the
// case where the two sensible streams have opposite signs.
const ATMOSPHERES: Array<[string, (n: number) => ReturnType<typeof createGasComposition>, number]> = [
  ['steam',      n => createGasComposition({ He: 1e-6 * n }), 1],
  ['air',        n => createGasComposition({ N2: 0.79 * n, O2: 0.21 * n }), 0],
  ['air+steam',  n => createGasComposition({ N2: 0.6 * n, O2: 0.16 * n }), 0.25],
];

console.log('\n=== Energy conservation (coolant + clad == chemical release) ===');
console.log('  The coolant is held COLDER than the cladding, so this would');
console.log('  fail if the two temperatures were ever swapped.\n');
console.log('  atmosphere    T (K)    Q_rxn (W)     clad (W)     coolant (W)   rel. error');
console.log('  ' + '-'.repeat(82));

let worstError = 0;
let sawReaction = false;

for (const [label, makeComp, steamFrac] of ATMOSPHERES) {
  for (const T of [1300, 1500, 1800]) {
    const T_cool = T - 300;
    for (const node of cladNodes) {
      const cool = state.flowNodes.get(node.oxidation!.associatedCoolantNode)!;
      const nMol = (1e5 * cool.volume) / (8.31446 * T_cool);
      cool.fluid.ncg = makeComp(nMol * (1 - steamFrac));
      cool.fluid.temperature = T_cool;
      cool.fluid.pressure = 1e5;
      cool.fluid.phase = 'vapor';
      cool.fluid.quality = 1;
      cool.fluid.iceFraction = 0;
      cool.fluid.mass = steamFrac * nMol * 0.018015;
      // Internal energy on the node's own scale: NCG as n*Cv*T, water as a
      // superheated vapour. steamSpecificEnergy reads this back.
      cool.fluid.internalEnergy = nMol * (1 - steamFrac) * 20.8 * T_cool +
        cool.fluid.mass * 3.0e6;
      node.temperature = T;
      node.oxidation!.oxidizedFraction = 0.01;
    }

    const rates = operator.computeRates(state);

    let qTotal = 0, cladW = 0, coolW = 0;
    for (const node of cladNodes) {
      const ox = node.oxidation!;
      cladW += (rates.thermalNodes.get(node.id)?.dTemperature ?? 0) *
        nodeHeatCapacity(node);
      // Reconstruct the chemical release from the stoichiometry the operator
      // used, so this is an independent number and not the operator's own
      // claim about itself.
      const r = rates.flowNodes.get(ox.associatedCoolantNode);
      const molH2 = r?.dNcg?.H2 ?? 0;
      const molO2Lost = -(r?.dNcg?.O2 ?? 0);
      qTotal += (molH2 / 2) * STEAM_REACTION_ENTHALPY +
        molO2Lost * AIR_REACTION_ENTHALPY;
    }
    const seen = new Set<string>();
    for (const node of cladNodes) {
      const id = node.oxidation!.associatedCoolantNode;
      if (seen.has(id)) continue;
      seen.add(id);
      coolW += rates.flowNodes.get(id)?.dEnergy ?? 0;
    }
    if (!(Math.abs(qTotal) > 0)) continue;
    sawReaction = true;

    const relError = Math.abs(cladW + coolW - qTotal) /
      Math.max(Math.abs(qTotal), Math.abs(coolW));
    worstError = Math.max(worstError, relError);

    console.log(`  ${label.padEnd(12)} ${T.toString().padStart(6)}  ` +
      `${qTotal.toExponential(3).padStart(12)}  ` +
      `${cladW.toExponential(3).padStart(12)}  ` +
      `${coolW.toExponential(3).padStart(12)}  ` +
      `${relError.toExponential(1).padStart(11)}`);
  }
}

if (!sawReaction) {
  throw new Error(
    `[check-cladding-energy] no atmosphere produced any oxidation, so the ` +
    `conservation check never ran. Either the kinetics have changed or the ` +
    `preset's cladding is not reachable by steam or oxygen.`);
}

if (!(worstError < 1e-10)) {
  throw new Error(
    `[check-cladding-energy] energy is not conserved across the ` +
    `cladding/coolant boundary: worst relative closure error ` +
    `${worstError.toExponential(3)} (must be < 1e-10). coolant dEnergy plus ` +
    `clad dT*C must equal the chemical release alone.`);
}
console.log(`\n  OK - worst closure error ${worstError.toExponential(2)} (limit 1e-10)`);

// The hydrogen must actually carry heat off the cladding: that is the whole
// point of injecting it at the metal's temperature rather than at 0 K.
{
  const node = cladNodes[0];
  const cool = state.flowNodes.get(node.oxidation!.associatedCoolantNode)!;
  const T = 1800, T_cool = 1500;
  const nMol = (1e5 * cool.volume) / (8.31446 * T_cool);
  cool.fluid.ncg = createGasComposition({ He: 1e-6 * nMol });
  cool.fluid.temperature = T_cool;
  cool.fluid.pressure = 1e5;
  cool.fluid.phase = 'vapor';
  cool.fluid.quality = 1;
  cool.fluid.iceFraction = 0;
  cool.fluid.mass = nMol * 0.018015;
  cool.fluid.internalEnergy = cool.fluid.mass * 3.0e6;
  node.temperature = T;
  node.oxidation!.oxidizedFraction = 0.01;

  const rates = operator.computeRates(state);
  const coolW = rates.flowNodes.get(cool.id)?.dEnergy ?? 0;
  if (!(coolW !== 0)) {
    throw new Error(
      `[check-cladding-energy] a steam reaction moved no energy into or out ` +
      `of the coolant at all - the sensible streams are not being booked.`);
  }
  console.log(`  Steam attack at ${T} K: the coolant exchanges ` +
    `${(coolW / 1e3).toFixed(1)} kW with the cladding through the reaction.`);
}

console.log();
