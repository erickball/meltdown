/**
 * The gas cushion's share of the same-fluid pressure response may be NEGATIVE.
 *
 * `PressureSolver.gasCushion` returns `perKgWater`, the gas partial
 * pressure's share of what a kilogram of the node's own fluid does to its
 * pressure. It is one half of a split (the other being the steam's share),
 * and only their SUM is physically required to be positive - the compliance
 * loop checks that sum on the combined c[i]. `gasCushion` used to demand
 * `perKgWater >= 0` on its own, which is the same mistake
 * docs/otsg-dryout-tangent-failure.md §9.3 found and fixed in
 * `twoPhaseTangent`, left standing one function away.
 *
 * The share goes negative whenever heating the node GROWS its free volume
 * (a_T = dV_free/dT > 0), because the gas partial pressure then falls with
 * temperature. That is the ordinary condition of a nearly-dry node: at high
 * quality the vapour's specific volume contracts with temperature much faster
 * than the liquid's expands, so dv/dT < 0 and a_T > 0. It killed an Xe-100
 * SGTR in an MSIV body at x = 0.9989 over a picomole of gas, where the
 * refused term was 16 orders of magnitude below the answer it was part of.
 *
 *   npx tsx scripts/test-gas-cushion-tangent.ts   (also part of `npm test`)
 */

import { WATER } from '../src/simulation/coolant';
import { test, assert, report, buildSim } from './lib/sim-harness';
import { PressureSolver } from '../src/simulation/operators/pressure-solver';
import { solveMixtureState } from '../src/simulation/mixture-properties';
import {
  saturatedLiquidDensity, saturatedVaporDensity,
  saturatedLiquidEnergy, saturatedVaporEnergy,
} from '../src/simulation/water-properties';
import { totalMoles, type GasComposition } from '../src/simulation/gas-properties';
import type { PlantComponent } from '../src/types';
import type { SimulationState } from '../src/simulation/types';

// The MSIV body that failed: 0.255 m³ at 624.26 K, almost all vapour.
const V_NODE = 0.255;
const T_FAIL = 624.2558040129718;
const V_LIQ_FAIL = 0.00005678547726628569;

function vessel(): [string, PlantComponent] {
  return ['val-msiv-2', {
    id: 'val-msiv-2', type: 'tank', label: 'MSIV body',
    position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    width: 0.5, height: Math.sqrt(V_NODE), wallThickness: 0.02,
    fillLevel: 0.5, pressureRating: 500,
    fluid: { temperature: T_FAIL, pressure: 1.6e7, phase: 'two-phase', quality: 0.5, flowRate: 0 },
    ports: [{ id: 'p', position: { x: 0, y: 0 }, direction: 'both' }],
  } as unknown as PlantComponent];
}

/**
 * Put the node into a saturated state at T_FAIL holding `nGas` moles, with
 * the liquid filling `V_liq` of the volume, and let solveMixtureState settle
 * the equilibrium exactly as the simulation would.
 */
function stateAt(nGas: number, V_liq: number): { state: SimulationState; m: number; x: number } {
  const sim = buildSim([vessel()], []);
  const node = sim.state.flowNodes.get('val-msiv-2')!;
  node.volume = V_NODE;

  const v_f = 1 / saturatedLiquidDensity(T_FAIL), v_g = 1 / saturatedVaporDensity(T_FAIL);
  const u_f = saturatedLiquidEnergy(T_FAIL), u_g = saturatedVaporEnergy(T_FAIL);
  const m_liq = V_liq / v_f;
  const m_vap = (V_NODE - V_liq) / v_g;
  const m = m_liq + m_vap;
  const x = m_vap / m;
  const U_water = m * (u_f + x * (u_g - u_f));

  const ncg: GasComposition = { N2: nGas } as unknown as GasComposition;
  const mix = solveMixtureState(m, U_water, V_NODE, nGas > 0 ? ncg : undefined, T_FAIL, WATER);

  const f = node.fluid;
  f.mass = m;
  f.internalEnergy = U_water + mix.gasEnergy;
  f.temperature = mix.temperature;
  f.pressure = mix.pressure;
  f.phase = mix.phase;
  f.quality = mix.quality;
  f.iceFraction = mix.iceFraction;
  f.ncg = nGas > 0 ? ncg : undefined;
  f.gasVolume = undefined; // let nodeGasVolume recompute from the inventory
  return { state: sim.state, m, x };
}

test('a nearly-dry node with a trace of gas is priced, not refused (Xe-100 SGTR MSIV)', () => {
  const { state, m, x } = stateAt(8.224099613865353e-13, V_LIQ_FAIL);
  const node = state.flowNodes.get('val-msiv-2')!;
  assert(node.fluid.phase === 'two-phase',
    `the reproduction needs a saturated node, got phase=${node.fluid.phase}`);
  assert(x > 0.99 && x < 1,
    `the reproduction needs a nearly-dry node, got quality=${x}`);
  assert(Math.abs(m - 29.7) < 0.5, `expected ~29.7 kg of water, got ${m}`);

  const solver = new PressureSolver();
  solver.solve(state, 0.01); // threw: "Invalid gas cushion for 'val-msiv-2'"

  const c = solver.lastComplianceUsed.get('val-msiv-2');
  assert(c !== undefined, 'the compliance loop should have priced the node');
  assert(c! > 0 && isFinite(c!),
    `the combined compliance is the quantity that must be positive, got ${c}`);
});

test('the gas share stays priced across the whole inventory range it scales over', () => {
  // perKgWater scales linearly with n (picomole: -1.8e-11 Pa/kg; 100 mol:
  // -2.5e3 Pa/kg), so the negative sign is structural, not round-off at small
  // n. Every one of these must be priced rather than refused.
  for (const nGas of [1e-13, 8.224e-13, 1e-10, 1e-6, 1e-3, 1, 10, 100]) {
    const { state } = stateAt(nGas, V_LIQ_FAIL);
    const node = state.flowNodes.get('val-msiv-2')!;
    assert(totalMoles(node.fluid.ncg!) > 0, `n=${nGas} should have left gas on the node`);
    const solver = new PressureSolver();
    solver.solve(state, 0.01);
    const c = solver.lastComplianceUsed.get('val-msiv-2');
    assert(c !== undefined && c > 0 && isFinite(c),
      `n=${nGas} mol: combined compliance should be finite and positive, got ${c}`);
  }
});

test('a wetter node with the same gas is priced too (the share is positive there)', () => {
  // Half full: dv/dT is dominated by the liquid's expansion, a_T < 0, and the
  // cushion share comes out positive. The guard change must not disturb this.
  const { state, x } = stateAt(1e-3, V_NODE * 0.5);
  assert(x < 0.5, `expected a wet node, got quality=${x}`);
  const solver = new PressureSolver();
  solver.solve(state, 0.01);
  const c = solver.lastComplianceUsed.get('val-msiv-2');
  assert(c !== undefined && c > 0 && isFinite(c),
    `combined compliance should be finite and positive, got ${c}`);
});

test('a pocket thinner than one molecule has a slope, or answers with nothing', () => {
  // Gas thins geometrically as it is carried from node to node. A blacked-out
  // 4-loop PWR reached 1e-280 mol, where squaring its pressure underflowed to
  // zero, the slope with it, and the run was stopped as diverged.
  const { state } = stateAt(1e-3, V_NODE * 0.5);
  const node = state.flowNodes.get('val-msiv-2')!;
  const solver = new PressureSolver() as unknown as {
    fillingCurve(n: typeof node, heated: boolean): { at(dm: number): { rise: number; slope: number } };
  };
  const dm = 1e-5;
  const row = (moles: number): { rise: number; slope: number } => {
    const ncg = { N2: moles } as unknown as GasComposition;
    return solver.fillingCurve({ ...node, fluid: { ...node.fluid, ncg } }, true).at(dm);
  };
  // While the pocket is far from full the response is linear in the gas
  const unit = row(1e-12);
  for (const nGas of [1e-100, 1e-160, 1e-200, 1e-280]) {
    const { slope } = row(nGas);
    const ratio = slope / nGas / (unit.slope / 1e-12);
    assert(Math.abs(ratio - 1) < 1e-6, `n=${nGas}: slope is ${ratio} of what the gas gives`);
  }
  assert(row(1e-320).rise < 1e-300, 'thinner still, it answers with nothing');
});

test('still water a hair past its boiling line takes a little more', () => {
  // A salt plant's boiler tube an hour into a blackout: called liquid, with 17 mL
  // of room in 5 m3. A first bubble there was put at -5651 Pa, and the curve at NaN
  const node = buildSim([vessel()], []).state.flowNodes.get('val-msiv-2')!;
  node.volume = 5.033842328926737;
  node.fluid = { ...node.fluid, phase: 'liquid', quality: 0, mass: 4455.366644431301,
    internalEnergy: 769920.997753852 * 4455.366644431301, temperature: 454.9413572267022, pressure: 1.05e6, ncg: undefined };
  const curve = (new PressureSolver() as unknown as {
    fillingCurve(n: typeof node, heated: boolean): { at(dm: number): { rise: number; slope: number } };
  }).fillingCurve(node, true);
  for (const dm of [0, 3.930826840768467e-6, 1e-3, 0.1]) {
    const { rise, slope } = curve.at(dm);
    assert(rise >= 0 && isFinite(rise) && slope >= 0 && isFinite(slope), `${dm} kg: rise ${rise}, slope ${slope}`);
  }
});

report('Gas cushion tangent');
