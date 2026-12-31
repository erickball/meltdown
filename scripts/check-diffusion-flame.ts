/**
 * Checks the pool-fire model in src/simulation/operators/diffusion-flame.ts.
 *
 * The load-bearing checks are the ones measuring quantities the operator does
 * not contain: the mass burning flux of a developed pool (against measured
 * pool-fire data for TWO fuels, where only one constant was set), the oxygen
 * concentration at which the flame goes out (against the measured ~15%, with
 * no limiting-oxygen number in the code), and the emergence of unburnt
 * surplus vapour when the room is starved.
 */
import { SimulationState, ThermalNode } from '../src/simulation/types';
import { DiffusionFlameRateOperator } from '../src/simulation/operators/diffusion-flame';
import { emptyGasComposition, GAS_PROPERTIES, speciesEnergy, T_REF, type GasSpecies } from '../src/simulation/gas-properties';
import { saturatedVaporEnergy } from '../src/simulation/water-properties';
import type { FlowNodeRates } from '../src/simulation/rk45-solver';
import { DIESEL, LUBE_OIL, heatOfCombustionPerFuelMass } from '../src/simulation/fuels';

let failures = 0;
function check(what: string, got: number, lo: number, hi: number, unit = '') {
  const ok = got >= lo && got <= hi;
  if (!ok) failures++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(50)} ${got.toPrecision(4)}${unit}` +
    (ok ? '' : `   expected ${lo}..${hi}${unit}`)
  );
}

const R = 8.31446;

/** Heat of burning the gas was given: its energy, less what the species it gained
 *  hold at T_REF (and those it lost held), and what `vaporized` kg/s of diesel
 *  came off the pool with over that. */
function burningHeat(g: FlowNodeRates, vaporized: number): number {
  let held = g.dMass * saturatedVaporEnergy(T_REF);
  for (const [gas, n] of Object.entries(g.dNcg ?? {})) held += (n as number) * speciesEnergy(gas as GasSpecies, T_REF);
  const warm = speciesEnergy('FuelVapor', DIESEL.gasificationTemperature) - speciesEnergy('FuelVapor', T_REF);
  return g.dEnergy - held - vaporized / GAS_PROPERTIES.FuelVapor.molecularWeight * warm;
}

/**
 * One pool in one room. `o2Fraction` is by volume of the room's dry gas, so
 * 0.2095 is air and lower values are a vitiated compartment.
 */
function fireState(opts: {
  fuel?: 'diesel' | 'lube-oil';
  mass?: number;
  area?: number;
  poolT?: number;
  roomT?: number;
  roomVolume?: number;
  o2Fraction?: number;
  fuelVaporMoles?: number;
}): SimulationState {
  const area = opts.area ?? 1;
  const roomT = opts.roomT ?? 300;
  const volume = opts.roomVolume ?? 1000;
  const o2f = opts.o2Fraction ?? 0.2095;
  // Total moles of gas filling the room at 1 atm
  const total = 101325 * volume / (R * roomT);
  const ncg = emptyGasComposition();
  ncg.O2 = total * o2f;
  ncg.N2 = total * (1 - o2f);
  ncg.FuelVapor = opts.fuelVaporMoles ?? 0;

  const node = {
    id: 'pool', label: 'Pool',
    temperature: opts.poolT ?? 293,
    mass: opts.mass ?? 400,
    specificHeat: 2000, thermalConductivity: 0.12,
    characteristicLength: 0.01, surfaceArea: area,
    heatGeneration: 0, maxTemperature: 2000,
    associatedVesselNode: 'room',
    fuelPool: {
      fuel: opts.fuel ?? 'diesel', area,
      floorArea: 100, floorRoughness: 1e-3,
    },
  } as unknown as ThermalNode;

  const room: any = {
    id: 'room', label: 'Room', isBoundary: false,
    volume, height: 5, elevation: 0,
    hydraulicDiameter: 10, flowArea: 200,
    fluid: {
      mass: 0, internalEnergy: 0, temperature: roomT, pressure: 101325,
      phase: 'vapor', quality: 1, ncg,
    },
  };

  return {
    time: 0,
    thermalNodes: new Map([['pool', node]]),
    flowNodes: new Map([['room', room]]),
    flowConnections: new Map(),
    convectionConnections: [], conductionConnections: [],
    components: { pumps: new Map(), valves: new Map() },
    neutronics: { power: 0, precursorConcentration: 0 },
  } as unknown as SimulationState;
}

function diag(state: SimulationState) {
  const op = new DiffusionFlameRateOperator();
  const rates = op.computeRates(state);
  return { op, rates, d: op.diagnostics.get('pool') };
}

console.log('\n--- Heat of combustion: one number, two descriptions -----------');
// The gas-phase value is derived from formation enthalpies; the condensed
// values are tabulated in fuels.ts. They describe the same chemistry and must
// agree to within the lumped surrogate's accuracy.
{
  const M = GAS_PROPERTIES.FuelVapor.molecularWeight;
  const vapor = (GAS_PROPERTIES.FuelVapor.formationEnthalpy - (-393510) - (-241826)) / M;
  check('CH2 vapour LHV from formation enthalpies', vapor / 1e6, 42, 45, ' MJ/kg');
  check('...vs diesel condensed LHV, ratio',
    vapor / heatOfCombustionPerFuelMass(DIESEL), 0.95, 1.10, 'x');
  check('...vs lube oil, ratio',
    vapor / heatOfCombustionPerFuelMass(LUBE_OIL), 0.95, 1.12, 'x');
}

console.log('\n--- Developed pool fire: mass burning flux ---------------------');
// THE calibration check. A pool already at its boiling point is in the
// energy-limited branch, which is where measured m''_inf values live:
// diesel 0.035-0.045 kg/m2-s. Only FLAME_SURFACE_EMISSIVITY was set, and it
// was set on diesel - so lube oil is a genuine prediction.
{
  const st = fireState({ fuel: 'diesel', poolT: DIESEL.gasificationTemperature, area: 4 });
  const { d } = diag(st);
  if (!d) throw new Error('no diagnostics for a burning pool');
  check('diesel burning flux', d.vaporRate / d.area, 0.030, 0.050, ' kg/m2s');
  // The ADIABATIC flame temperature, which for a hydrocarbon in air measures
  // ~2200-2300 K. A real sooty flame radiates from nearer 1400 K; that gap
  // lives in SURFACE_RADIATION_COUPLING, not here, so this must NOT be the
  // lower number (see the operator header).
  check('adiabatic flame temperature in air', d.flameTemperature, 2100, 2400, ' K');
  check('flame is sustained in air', d.sustained, 0.97, 1.0);
  // Heat release per unit area: m'' x dHc, the standard ~1.5-2 MW/m2 for diesel
  check('heat release per unit area', d.power / d.area / 1e6, 1.2, 2.2, ' MW/m2');
  // Energy limb must be the binding one at boiling, not diffusion
  check('energy limit is the binding limb',
    d.energyLimit < d.diffusionLimit ? 1 : 0, 1, 1);
}
{
  const st = fireState({ fuel: 'lube-oil', poolT: LUBE_OIL.gasificationTemperature, area: 4 });
  const { d } = diag(st);
  // Heavy oils measure ~0.035-0.06 kg/m2-s - predicted, not fitted
  check('lube oil burning flux (prediction)', d!.vaporRate / d!.area, 0.025, 0.075, ' kg/m2s');
}

console.log('\n--- A cold pool will not light (emergent flash point) ----------');
// At 293 K diesel's surface vapour is ~0.02% - far below anything flammable -
// so the diffusion limb pins the rate near zero even though a flame is
// nominally present. No flash point is consulted.
{
  const cold = fireState({ poolT: 293, area: 4 });
  const hot = fireState({ poolT: DIESEL.gasificationTemperature, area: 4 });
  const dc = diag(cold).d!;
  const dh = diag(hot).d!;
  check('cold pool vaporisation vs boiling pool', dc.vaporRate / dh.vaporRate, 0, 1e-3, 'x');
  check('cold pool flux', dc.vaporRate / dc.area, 0, 1e-4, ' kg/m2s');
  check('diffusion limit binds when cold',
    dc.diffusionLimit < dc.energyLimit ? 1 : 0, 1, 1);
}

console.log('\n--- Vitiation extinction (measured ~15% O2) --------------------');
// Sweep the room oxygen and find where the flame gives out. The code contains
// no limiting-oxygen concentration; it has a critical flame TEMPERATURE, and
// this is where that lands.
{
  let extinction = NaN;
  for (let x = 0.21; x > 0.02; x -= 0.001) {
    const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4, o2Fraction: x });
    const d = diag(st).d!;
    if (d.sustained < 0.5) { extinction = x; break; }
  }
  check('limiting oxygen, by volume', extinction * 100, 12, 18, ' %');
  // Monotone: less oxygen must never burn better
  const rates = [0.21, 0.18, 0.16, 0.14].map(x =>
    diag(fireState({ poolT: DIESEL.gasificationTemperature, area: 4, o2Fraction: x })).d!.burnRate);
  let monotone = 1;
  for (let i = 1; i < rates.length; i++) if (rates[i] > rates[i - 1]) monotone = 0;
  check('burn rate falls monotonically with O2', monotone, 1, 1);
  // Flame temperature must be what is doing it
  const vit = diag(fireState({ poolT: DIESEL.gasificationTemperature, area: 4, o2Fraction: 0.13 })).d!;
  check('flame temperature at 13% O2', vit.flameTemperature, 900, 1700, ' K');
}

console.log('\n--- Starved fire vents unburnt fuel ----------------------------');
// Below the extinction point the pool keeps gasifying on residual feedback
// while the flame cannot consume it, so surplus vapour must appear in the
// gas. This is the backdraft feedstock, and the premixed operator's business.
{
  const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4, o2Fraction: 0.10 });
  const { rates, d } = diag(st);
  check('flame is out at 10% O2', d!.sustained, 0, 0.1);
  check('surplus = all of the vapour when out',
    d!.surplusRate / d!.vaporRate, 0.98, 1.0, 'x');
  const g = rates.flowNodes.get('room');
  check('FuelVapor entering the gas', (g?.dNcg?.FuelVapor ?? 0) > 0 ? 1 : 0, 1, 1);
  check('no O2 consumed with the flame out', Math.abs(g?.dNcg?.O2 ?? 0), 0, 1e-12, ' mol/s');
}

console.log('\n--- Conservation ------------------------------------------------');
// Every kg leaving the pool must arrive somewhere: products, surplus, water.
{
  const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4 });
  const { rates, d } = diag(st);
  const t = rates.thermalNodes.get('pool')!;
  const g = rates.flowNodes.get('room')!;
  const poolLoss = -(t.dMass ?? 0);
  check('pool mass loss equals vaporisation', poolLoss / d!.vaporRate, 0.999, 1.001, 'x');
  // Carbon: every mole of CO2 made must be carbon that left the pool, plus
  // whatever left unburnt as CH2
  const carbonOut = (g.dNcg?.CO2 ?? 0) + (g.dNcg?.FuelVapor ?? 0);
  const carbonIn = d!.vaporRate * DIESEL.carbonAtoms /
    (DIESEL.carbonAtoms * 0.012011 + DIESEL.hydrogenAtoms * 0.001008);
  check('carbon balance out/in', carbonOut / carbonIn, 0.97, 1.03, 'x');
  // Energy: chemical release splits between the gas and the pool surface
  const released = d!.power;
  const accounted = burningHeat(g, d!.vaporRate) + d!.feedbackPower;
  check('energy release accounted for', accounted / released, 0.999, 1.001, 'x');
  // The surface gets a net heat sink (gasification costs more than feedback
  // returns) unless already at boiling - here it is at boiling, so the
  // temperature rate should be near zero or negative, never a runaway
  check('surface not driven above boiling', (t.dTemperature ?? 0) <= 1 ? 1 : 0, 1, 1);
}

console.log('\n--- Radiation lands on the compartment, not in the gas ----------');
// A fire radiates ~30% of its output and the gas is nearly transparent to
// it, so that share must heat the structures bounding the room. Give the
// room a wall and a ceiling of different areas and check both the split and
// that nothing is created or lost.
{
  const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4 });
  const mkWall = (id: string, area: number) => ({
    id, label: id, temperature: 300, mass: 5000, specificHeat: 500,
    thermalConductivity: 50, characteristicLength: 0.2, surfaceArea: area,
    heatGeneration: 0, maxTemperature: 1800,
  } as unknown as ThermalNode);
  st.thermalNodes.set('wall', mkWall('wall', 60));
  st.thermalNodes.set('ceiling', mkWall('ceiling', 20));
  (st as any).convectionConnections = [
    { id: 'c1', thermalNodeId: 'wall', flowNodeId: 'room', surfaceArea: 60 },
    { id: 'c2', thermalNodeId: 'ceiling', flowNodeId: 'room', surfaceArea: 20 },
    // The pool convects to the room too, and must NOT get a second share
    { id: 'c3', thermalNodeId: 'pool', flowNodeId: 'room', surfaceArea: 4 },
  ];

  const { rates, d } = diag(st);
  check('radiation reaching structures', d!.radiationToStructures / 1e6, 1.0, 2.5, ' MW');
  check('none unaccounted for', d!.radiationUnaccounted, 0, 0, ' W');
  // Both cold, so the T^4 weights are nearly equal and the split reduces to
  // area: 60 vs 20 means the wall takes three quarters.
  const wallRate = rates.thermalNodes.get('wall')!.dTemperature;
  const ceilRate = rates.thermalNodes.get('ceiling')!.dTemperature;
  const wallPower = wallRate * 5000 * 500;
  const ceilPower = ceilRate * 5000 * 500;
  check('cold enclosure: wall/ceiling ratio (areas 60:20)', wallPower / ceilPower, 2.9, 3.1, 'x');
  check('structures receive the reported total',
    (wallPower + ceilPower) / d!.radiationToStructures, 0.999, 1.001, 'x');
  // The gas must now get only the CONVECTIVE share, markedly less than before
  const g = rates.flowNodes.get('room')!;
  check('gas receives the non-radiative share only',
    burningHeat(g, d!.vaporRate) / d!.power, 0.65, 0.72, 'x');
  // Total books: surface feedback + structures + gas = chemical release
  const total = d!.feedbackPower + wallPower + ceilPower + burningHeat(g, d!.vaporRate);
  check('energy conserved across all three sinks', total / d!.power, 0.999, 1.001, 'x');
  // And the fire must be heating the structures appreciably - this is the
  // path by which a fire will eventually ignite things elsewhere
  check('wall heating rate', wallRate * 3600, 50, 3000, ' K/h');
  check('enclosure temperature reported', d!.enclosureTemperature, 299, 301, ' K');
}

console.log('\n--- A hot surface takes less than its area share ----------------');
// The T^4 weighting, which is the whole reason the split is not by area
// alone: a wall already glowing radiates most of it straight back, so its NET
// take falls. Two walls of EQUAL area, one cold and one hot.
{
  const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4 });
  const mkWall = (id: string, area: number, T: number) => ({
    id, label: id, temperature: T, mass: 5000, specificHeat: 500,
    thermalConductivity: 50, characteristicLength: 0.2, surfaceArea: area,
    heatGeneration: 0, maxTemperature: 2600,
  } as unknown as ThermalNode);
  st.thermalNodes.set('cold', mkWall('cold', 40, 300));
  st.thermalNodes.set('hot', mkWall('hot', 40, 1800));
  (st as any).convectionConnections = [
    { id: 'c1', thermalNodeId: 'cold', flowNodeId: 'room', surfaceArea: 40 },
    { id: 'c2', thermalNodeId: 'hot', flowNodeId: 'room', surfaceArea: 40 },
  ];
  const { rates, d } = diag(st);
  const coldPower = rates.thermalNodes.get('cold')!.dTemperature * 5000 * 500;
  const hotPower = rates.thermalNodes.get('hot')!.dTemperature * 5000 * 500;
  // Equal areas, so area-weighting alone would give exactly 1.0
  check('cold/hot power ratio at equal area', coldPower / hotPower, 1.5, 6, 'x');
  check('hot wall still receives something', hotPower > 0 ? 1 : 0, 1, 1);
  // Conservation must survive the reweighting
  check('split still sums to the radiated total',
    (coldPower + hotPower) / d!.radiationToStructures, 0.999, 1.001, 'x');
  // The enclosure temperature is the T^4 mean of 300 and 1800, which is well
  // above their arithmetic mean - the point of weighting in T^4
  check('enclosure T^4 mean of 300 and 1800 K', d!.enclosureTemperature, 1500, 1520, ' K');
}

console.log('\n--- A surface at flame temperature takes nothing ----------------');
// The limit of the above. Radiation then has nowhere to go and must be
// reported as unaccounted rather than vanishing or being created.
{
  const st = fireState({ poolT: DIESEL.gasificationTemperature, area: 4 });
  st.thermalNodes.set('glowing', {
    id: 'glowing', label: 'glowing', temperature: 3000, mass: 5000,
    specificHeat: 500, thermalConductivity: 50, characteristicLength: 0.2,
    surfaceArea: 80, heatGeneration: 0, maxTemperature: 4000,
  } as unknown as ThermalNode);
  (st as any).convectionConnections = [
    { id: 'c1', thermalNodeId: 'glowing', flowNodeId: 'room', surfaceArea: 80 },
  ];
  const { rates, d } = diag(st);
  check('nothing reaches a surface hotter than the flame',
    Math.abs(rates.thermalNodes.get('glowing')?.dTemperature ?? 0), 0, 1e-12, ' K/s');
  check('radiation reported unaccounted instead',
    d!.radiationUnaccounted / (d!.radiationToStructures + d!.radiationUnaccounted),
    0.999, 1.001, 'x');
  // Books still close: it went to the gas
  const g = rates.flowNodes.get('room')!;
  check('energy still conserved', (burningHeat(g, d!.vaporRate) + d!.feedbackPower) / d!.power, 0.999, 1.001, 'x');
}

console.log('\n--- PVC cannot pool, diesel in a vacuum cannot burn -------------');
{
  const noGas = fireState({ poolT: 500, area: 1 });
  (noGas.flowNodes.get('room') as any).fluid.ncg = undefined;
  const { d } = diag(noGas);
  check('no gas space: nothing burns', d === undefined ? 1 : 0, 1, 1);

  const orphan = fireState({ poolT: 500, area: 1 });
  (orphan.thermalNodes.get('pool') as any).associatedVesselNode = 'nowhere';
  try {
    diag(orphan);
    console.log('FAIL  a pool with no gas space was accepted');
    failures++;
  } catch { console.log('ok    a pool naming a missing gas space fails loudly'); }
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
