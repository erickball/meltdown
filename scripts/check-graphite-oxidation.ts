/**
 * Sweep the graphite oxidation model across temperature and atmosphere.
 *
 *   npx tsx scripts/check-graphite-oxidation.ts [preset.json]
 *
 * Prints, for each graphite node, the carbon loss rate and the Thiele
 * effectiveness of each reaction. Watch for three things:
 *
 *  - eta falling from ~1 towards 0 as temperature rises. That is the shift
 *    from whole-volume attack (zone I) to a thin reacting skin (zone II),
 *    and it happens on its own - there is no regime switch in the code.
 *  - Air producing heat and steam consuming it. An air ingress is a fire; a
 *    steam ingress is a gasification the core has to pay for.
 *  - The pebbles losing carbon faster than the reflector at the same
 *    temperature, because they are smaller and finer-grained.
 */

import { buildSimFromFile } from './lib/sim-harness';
import {
  GraphiteOxidationRateOperator,
  getGraphiteOxidationDiagnostics,
} from '../src/simulation/operators/graphite-oxidation';
import { createGasComposition } from '../src/simulation/gas-properties';
import { coFraction, graphiteSensibleEnergy } from '../src/simulation/graphite';
import { nodeHeatCapacity } from '../src/simulation/operators/rate-operators';

const presetPath = process.argv[2] ?? 'src/presets/htgr.json';
const sim = buildSimFromFile(presetPath);
const state = sim.state;

const graphiteNodes = [...state.thermalNodes.values()].filter(n => n.graphiteOxidation);
if (graphiteNodes.length === 0) {
  console.log(`No graphite nodes in ${presetPath}.`);
  process.exit(0);
}

console.log(`\nGraphite nodes: ${graphiteNodes.map(n =>
  `${n.id} (${n.graphiteOxidation!.grade}, ${(n.mass / 1000).toFixed(1)} t, ` +
  `L_c=${(n.graphiteOxidation!.characteristicLength * 1000).toFixed(1)} mm)`).join(', ')}`);

const operator = new GraphiteOxidationRateOperator();

// Atmospheres to test, at 1 bar in the core gas volume. Moles are set from
// the node volume so each case is a genuine 1-bar fill at 1000 K.
const ATMOSPHERES: Array<[string, (nMol: number) => ReturnType<typeof createGasComposition>, number]> = [
  ['air',       n => createGasComposition({ N2: 0.79 * n, O2: 0.21 * n }), 0],
  ['He + air',  n => createGasComposition({ He: 0.9 * n, N2: 0.079 * n, O2: 0.021 * n }), 0],
  ['steam',     n => createGasComposition({ He: 0.01 * n }), 1],
  ['CO2',       n => createGasComposition({ CO2: n }), 0],
];

for (const [label, makeComp, steamFrac] of ATMOSPHERES) {
  console.log(`\n=== ${label} at 1 bar ===`);
  console.log('    T (K)   ' + graphiteNodes.map(n =>
    `${n.id.replace(/^.*-/, '').padEnd(10)} eta      kg C/s     `).join(''));
  console.log('  ' + '-'.repeat(20 + graphiteNodes.length * 32));

  for (const T of [600, 800, 1000, 1200, 1400, 1600, 1800]) {
    const cells: string[] = [];
    for (const node of graphiteNodes) {
      const gas = state.flowNodes.get(node.graphiteOxidation!.associatedGasNode)!;
      // 1 bar of gas at T in this node's volume
      const nMol = (1e5 * gas.volume) / (8.31446 * T);
      gas.fluid.ncg = makeComp(nMol * (1 - steamFrac));
      gas.fluid.temperature = T;
      gas.fluid.pressure = 1e5;
      gas.fluid.phase = 'vapor';
      gas.fluid.quality = 1;
      gas.fluid.mass = steamFrac * nMol * 0.018015;
      node.temperature = T;

      operator.computeRates(state);
      const d = getGraphiteOxidationDiagnostics().get(node.id);
      const total = d ? Object.values(d.carbonRate).reduce((a, b) => a + b, 0) : 0;
      // Report the effectiveness of whichever reaction is actually running
      const dominant = d
        ? (Object.keys(d.carbonRate) as Array<keyof typeof d.carbonRate>)
            .reduce((a, b) => (d.carbonRate[a] >= d.carbonRate[b] ? a : b))
        : 'O2';
      const eta = d ? d.effectiveness[dominant] : 1;
      cells.push(`${eta.toFixed(3).padStart(8)}  ${total.toExponential(2).padStart(10)}  `);
    }
    console.log(`  ${T.toString().padStart(7)}   ${cells.join('')}`);
  }
}

// ============================================================================
// Energy conservation across the solid/gas boundary
// ============================================================================
//
// The operator moves three sensible streams as well as the chemical release
// (see the SENSIBLE ENERGY note in graphite-oxidation.ts). The books must
// close on the chemical release ALONE:
//
//   gas dEnergy + solid dT*C - carbon leaving the solid as mass  ==  Q_rxn
//
// If this drifts, either the products are arriving at the wrong temperature
// or the carbon's sensible energy is being double counted - both of which
// show up as a core that runs hot while its own exhaust runs cold.
console.log('\n=== Energy conservation (gas + solid == chemical release) ===');
console.log('  Each row: the three sensible streams, and the closure error.');
console.log('\n  atmosphere   T (K)   Q_rxn (W)    exhaust (W)   solid (W)     gas (W)      rel. error');
console.log('  ' + '-'.repeat(96));

// Summed over the WHOLE plant, because several graphite nodes share one gas
// node: a per-node closure would be comparing one node's release against
// every node's contribution to the gas it breathes.
let worstError = 0;
for (const [label, makeComp, steamFrac] of ATMOSPHERES) {
  for (const T of [800, 1200, 1600]) {
    // The gas sits COLDER than the graphite on purpose: it is the T_gas vs
    // T_solid difference that makes the exhaust term non-trivial, and a run
    // at T_gas == T_solid would pass with the two temperatures swapped.
    const T_gas = T - 200;
    for (const node of graphiteNodes) {
      const gas = state.flowNodes.get(node.graphiteOxidation!.associatedGasNode)!;
      const nMol = (1e5 * gas.volume) / (8.31446 * T);
      gas.fluid.ncg = makeComp(nMol * (1 - steamFrac));
      gas.fluid.temperature = T_gas;
      gas.fluid.pressure = 1e5;
      gas.fluid.phase = 'vapor';
      gas.fluid.quality = 1;
      gas.fluid.mass = steamFrac * nMol * 0.018015;
      gas.fluid.internalEnergy = nMol * (1 - steamFrac) * 20.8 * T_gas +
        gas.fluid.mass * 3.0e6;
      node.temperature = T;
    }

    const rates = operator.computeRates(state);
    const diag = getGraphiteOxidationDiagnostics();

    let qTotal = 0, exhaustTotal = 0, solidW = 0, carbonW = 0, gasW = 0;
    for (const node of graphiteNodes) {
      const d = diag.get(node.id);
      if (!d) continue;
      qTotal += d.reactionHeatRate;
      exhaustTotal += d.exhaustHeatRate;
      solidW += (rates.thermalNodes.get(node.id)?.dTemperature ?? 0) *
        nodeHeatCapacity(node);
      // The carbon's sensible energy, which the node parts with when the
      // integrator drops its mass at fixed temperature. This is the INTEGRAL
      // of cp, not cp(T)*T - graphite's cp rises steeply enough that the two
      // differ by ~50% at 1500 K, and the wrong one would hide a real leak.
      const carbonTotal = Object.values(d.carbonRate).reduce((a, b) => a + b, 0);
      carbonW += carbonTotal * graphiteSensibleEnergy(node.temperature);
    }
    for (const [, r] of rates.flowNodes) gasW += r.dEnergy;
    if (!(Math.abs(qTotal) > 0)) continue;

    const closure = solidW + gasW - carbonW;
    const relError = Math.abs(closure - qTotal) /
      Math.max(Math.abs(qTotal), Math.abs(gasW));
    worstError = Math.max(worstError, relError);

    console.log(`  ${label.padEnd(11)} ${T.toString().padStart(6)}  ` +
      `${qTotal.toExponential(2).padStart(11)}  ` +
      `${exhaustTotal.toExponential(2).padStart(12)}  ` +
      `${solidW.toExponential(2).padStart(11)}  ` +
      `${gasW.toExponential(2).padStart(11)}  ` +
      `${relError.toExponential(1).padStart(11)}`);
  }
}

if (!(worstError < 1e-10)) {
  throw new Error(
    `[check-graphite-oxidation] energy is not conserved across the solid/gas ` +
    `boundary: worst relative closure error ${worstError.toExponential(3)} ` +
    `(must be < 1e-10). gas dEnergy + solid dT*C - carbon sensible must equal ` +
    `the chemical release alone - see the SENSIBLE ENERGY note in ` +
    `graphite-oxidation.ts for the three streams that have to balance.`);
}
console.log(`\n  OK - worst closure error ${worstError.toExponential(2)} (limit 1e-10)`);

// The exhaust term must be a real loss to the solid in a hot air fire, not a
// rounding artefact: that is the whole point of the change that added it.
{
  const node = graphiteNodes[0];
  const gas = state.flowNodes.get(node.graphiteOxidation!.associatedGasNode)!;
  const T = 1500, T_gas = 1300;
  const nMol = (1e5 * gas.volume) / (8.31446 * T);
  gas.fluid.ncg = createGasComposition({ N2: 0.79 * nMol, O2: 0.21 * nMol });
  gas.fluid.temperature = T_gas;
  gas.fluid.pressure = 1e5;
  gas.fluid.phase = 'vapor';
  gas.fluid.quality = 1;
  gas.fluid.mass = 0;
  gas.fluid.internalEnergy = nMol * 20.8 * T_gas;
  node.temperature = T;
  operator.computeRates(state);
  const d = getGraphiteOxidationDiagnostics().get(node.id)!;
  const share = d.exhaustHeatRate / d.reactionHeatRate;
  console.log(`\n  Hot air fire at ${T} K: the product gas carries off ` +
    `${(100 * share).toFixed(0)}% of the chemical release.`);
  if (!(share > 0.1 && share < 0.6)) {
    throw new Error(
      `[check-graphite-oxidation] a CO-dominated burn should lose roughly a ` +
      `quarter of its heat to its own exhaust; got ${(100 * share).toFixed(1)}%. ` +
      `Either the products are no longer injected at the solid's temperature, ` +
      `or the CO/CO2 split has moved.`);
  }
}

console.log('\n=== CO/CO2 product split (Arthur) ===');
console.log('  Hot graphite keeps only a fraction of the heat at its surface;');
console.log('  the rest leaves as CO for the combustion operator to burn.');
console.log('\n    T (K)    CO fraction    surface heat (kJ/mol C)');
console.log('  ' + '-'.repeat(48));
for (const T of [600, 800, 1000, 1200, 1400, 1600, 1800]) {
  const f = coFraction(T);
  const q = f * 110.5 + (1 - f) * 393.5;
  console.log(`  ${T.toString().padStart(7)}   ${f.toFixed(3).padStart(10)}   ${q.toFixed(0).padStart(16)}`);
}
console.log();
