/**
 * Checks solid combustibles - cable insulation decomposing and burning.
 *
 * The load-bearing checks measure things the kinetics were not fitted to:
 * where each polymer actually becomes active, that PVC gives way first, and
 * that a PVC tray makes a markedly worse fire than an XLPE one of the same
 * mass purely because of its chlorine.
 */
import { SimulationState, ThermalNode } from '../src/simulation/types';
import { DiffusionFlameRateOperator } from '../src/simulation/operators/diffusion-flame';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import {
  XLPE_INSULATION, PVC_INSULATION, DIESEL,
  pyrolysisRateConstant, heatOfCombustionPerFuelMass,
} from '../src/simulation/fuels';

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

/** One cable tray in one room. */
function cableState(opts: {
  fuel?: 'xlpe' | 'pvc';
  mass?: number;
  area?: number;
  solidT?: number;
  o2Fraction?: number;
}): SimulationState {
  const area = opts.area ?? 20;
  const volume = 1000;
  const o2f = opts.o2Fraction ?? 0.2095;
  const total = 101325 * volume / (R * 300);
  const ncg = emptyGasComposition();
  ncg.O2 = total * o2f;
  ncg.N2 = total * (1 - o2f);

  const node = {
    id: 'tray', label: 'Cable tray',
    temperature: opts.solidT ?? 300,
    mass: opts.mass ?? 100,
    specificHeat: (opts.fuel === 'pvc' ? PVC_INSULATION : XLPE_INSULATION).specificHeat,
    thermalConductivity: 0.3,
    characteristicLength: 0.01, surfaceArea: area,
    heatGeneration: 0, maxTemperature: 1500,
    associatedVesselNode: 'room',
    combustible: { fuel: opts.fuel ?? 'xlpe', initialMass: opts.mass ?? 100 },
  } as unknown as ThermalNode;

  const wall = {
    id: 'wall', label: 'Wall', temperature: 300, mass: 20000, specificHeat: 500,
    thermalConductivity: 50, characteristicLength: 0.2, surfaceArea: 200,
    heatGeneration: 0, maxTemperature: 1800,
  } as unknown as ThermalNode;

  const room: any = {
    id: 'room', label: 'Room', isBoundary: false,
    volume, height: 5, elevation: 0, hydraulicDiameter: 10, flowArea: 200,
    fluid: {
      mass: 0, internalEnergy: 0, temperature: 300, pressure: 101325,
      phase: 'vapor', quality: 1, ncg,
    },
  };

  return {
    time: 0,
    thermalNodes: new Map([['tray', node], ['wall', wall]]),
    flowNodes: new Map([['room', room]]),
    flowConnections: new Map(),
    convectionConnections: [
      { id: 'c1', thermalNodeId: 'wall', flowNodeId: 'room', surfaceArea: 200 },
      { id: 'c2', thermalNodeId: 'tray', flowNodeId: 'room', surfaceArea: area },
    ],
    conductionConnections: [],
    components: { pumps: new Map(), valves: new Map() },
    neutronics: { power: 0, precursorConcentration: 0 },
  } as unknown as SimulationState;
}

function diag(state: SimulationState) {
  const op = new DiffusionFlameRateOperator();
  const rates = op.computeRates(state);
  return { rates, d: op.diagnostics.get('tray') };
}

console.log('\n--- Where the kinetics put each polymer ------------------------');
// Half-life ln2/k, from Ea and A together. These temperatures are not in the
// data; they are what the pair implies.
const halfLife = (f: typeof XLPE_INSULATION, T: number) =>
  Math.log(2) / pyrolysisRateConstant(f, T);
check('XLPE half-life at 600 K', halfLife(XLPE_INSULATION, 600) / 86400, 1, 100, ' days');
check('XLPE half-life at 700 K', halfLife(XLPE_INSULATION, 700) / 60, 1, 20, ' min');
check('XLPE half-life at 800 K', halfLife(XLPE_INSULATION, 800), 0.3, 10, ' s');
check('PVC half-life at 450 K', halfLife(PVC_INSULATION, 450) / 3600, 1, 200, ' h');
check('PVC half-life at 540 K', halfLife(PVC_INSULATION, 540) / 60, 1, 20, ' min');
check('PVC half-life at 650 K', halfLife(PVC_INSULATION, 650), 1, 60, ' s');
// THE sequencing claim: PVC gives way far earlier than XLPE
check('XLPE/PVC half-life ratio at 600 K',
  halfLife(XLPE_INSULATION, 600) / halfLife(PVC_INSULATION, 600), 100, 1e7, 'x');

console.log('\n--- A cold tray is inert ---------------------------------------');
{
  const { d } = diag(cableState({ solidT: 300 }));
  check('XLPE mass loss at 300 K', d ? d.vaporRate : 0, 0, 1e-12, ' kg/s');
  const { d: d2 } = diag(cableState({ solidT: 450 }));
  check('XLPE mass loss at 450 K', d2 ? d2.vaporRate : 0, 0, 1e-9, ' kg/s');
}

console.log('\n--- A hot tray burns -------------------------------------------');
// NOTE the numbers here are from a SINGLE evaluation with the temperature
// pinned at 750 K, so the reported 170 MW is not the model's answer for a
// cable fire - a tray pyrolysing that hard cools itself out of the regime
// within seconds. The physical rate is in the integrated section below.
// These checks are only asserting that the solid path is wired up and that
// the right limbs are in play.
{
  const { d } = diag(cableState({ fuel: 'xlpe', solidT: 750, mass: 100, area: 20 }));
  check('XLPE burning', d!.burnRate, 1e-3, 10, ' kg/s');
  check('flame sustained in air', d!.sustained, 0.97, 1.0);
  check('heat release', d!.power / 1e6, 0.05, 200, ' MW');
  // The pyrolysis limb must be the only one - no vapour pressure involved
  check('no diffusion limb for a solid', Number.isFinite(d!.diffusionLimit) ? 0 : 1, 1, 1);
  check('no energy limb for a solid', Number.isFinite(d!.energyLimit) ? 0 : 1, 1, 1);
  // Gasification must COOL the tray: L_g is paid out of its own heat
  const { rates } = diag(cableState({ fuel: 'xlpe', solidT: 750, mass: 100, area: 20 }));
  check('pyrolysis cools the tray', rates.thermalNodes.get('tray')!.dTemperature < 0 ? 1 : 0, 1, 1);
  // And it must heat the wall, which is how a fire reaches anything else
  check('wall is heated', rates.thermalNodes.get('wall')!.dTemperature > 0 ? 1 : 0, 1, 1);
}

console.log('\n--- The self-regulated burning rate (integrated) ----------------');
// A SINGLE evaluation at a pinned 750 K reports ~3.9 kg/s and 170 MW, which
// is nonsense for a cable tray - but it is an artefact of the test pinning
// the temperature, not of the model. A tray pyrolysing that fast pays its own
// heat of gasification and cools at ~12 K/s, so the rate collapses. The
// physical quantity is where that settles, and it only exists when
// integrated. This is what the pure-Arrhenius rate is for: the energy balance
// is the regulator, so no separate energy limb is needed.
{
  const st = cableState({ fuel: 'xlpe', solidT: 750, mass: 100, area: 20 });
  const node = st.thermalNodes.get('tray')!;
  const op = new DiffusionFlameRateOperator();
  let t = 0;
  const peak = { power: 0 };
  while (t < 600) {
    const rates = op.computeRates(st);
    const tr = rates.thermalNodes.get('tray');
    const d = op.diagnostics.get('tray');
    if (!tr || !d) break;
    const dt = Math.min(op.getMaxStableDt(st), 0.25, 600 - t);
    if (!(dt > 0)) break;
    node.temperature += (tr.dTemperature ?? 0) * dt;
    node.mass = Math.max(0, node.mass + (tr.dMass ?? 0) * dt);
    t += dt;
    // Peak FLUX, sampled with the area it had at the time - dividing a peak
    // power by the final shrunken area compares different-sized fires
    if (t > 60 && d.area > 0) peak.power = Math.max(peak.power, d.power / d.area);
    if (node.mass <= 1e-6) break;
  }
  const d = op.diagnostics.get('tray')!;
  // Settles into the pyrolysis range rather than running away or going cold.
  // With the area shrinking alongside the mass this must now hold all the way
  // down instead of climbing to ~1200 K as the tray is consumed.
  check('settled tray temperature', node.temperature, 620, 780, ' K');
  // THE number a fire engineer would check: heat release per unit area.
  // Cable tray fires measure 150-400 kW/m2.
  check('settled heat release per unit area', d.power / d.area / 1e3, 100, 500, ' kW/m2');
  check('peak heat release per unit area after 60 s',
    peak.power / 1e3, 100, 600, ' kW/m2');
  // The regulation itself: gasification must be paying out roughly what the
  // flame returns, which is what pins the temperature
  check('feedback vs gasification cost',
    d.feedbackPower / (d.vaporRate * 1.1e6), 0.8, 1.25, 'x');
  // 100 kg of polymer at ~6 MW is ~12 minutes of fire, so being mostly gone
  // at 10 minutes is right - what matters is that it lasted minutes, not
  // seconds, and that it was still burning steadily on the way down.
  check('fraction consumed in 10 min', 1 - node.mass / 100, 0.5, 1.0, 'x');
}

console.log('\n--- PVC is the worse fuel, for its chlorine ---------------------');
// Same mass, same area, both well into their pyrolysis range. PVC must give
// less heat per kg of polymer and must put HCl into the room.
{
  const x = diag(cableState({ fuel: 'xlpe', solidT: 800, mass: 100, area: 20 }));
  const p = diag(cableState({ fuel: 'pvc', solidT: 800, mass: 100, area: 20 }));
  check('heat per kg gasified, XLPE',
    x.d!.power / x.d!.vaporRate / 1e6, 40, 46, ' MJ/kg');
  check('heat per kg gasified, PVC',
    p.d!.power / p.d!.vaporRate / 1e6, 15, 20, ' MJ/kg');
  check('PVC/XLPE heat per kg',
    (p.d!.power / p.d!.vaporRate) / (x.d!.power / x.d!.vaporRate), 0.36, 0.46, 'x');
  // Against the independently derived condensed-phase value
  check('...vs heatOfCombustionPerFuelMass ratio',
    heatOfCombustionPerFuelMass(PVC_INSULATION) / heatOfCombustionPerFuelMass(XLPE_INSULATION),
    0.36, 0.46, 'x');
  // HCl, and only from PVC
  const pg = p.rates.flowNodes.get('room')!;
  const xg = x.rates.flowNodes.get('room')!;
  check('PVC releases HCl', (pg.dNcg?.HCl ?? 0) > 0 ? 1 : 0, 1, 1);
  check('XLPE releases none', xg.dNcg?.HCl ?? 0, 0, 0, ' mol/s');
  // 58.3% of PVC's mass is HCl, so check the stream against the mass loss
  check('HCl mass fraction of PVC gasified',
    (pg.dNcg!.HCl * 0.036458) / p.d!.vaporRate, 0.575, 0.590, 'x');
}

console.log('\n--- Vitiation puts a cable fire out too ------------------------');
{
  const air = diag(cableState({ fuel: 'xlpe', solidT: 800, o2Fraction: 0.21 }));
  const low = diag(cableState({ fuel: 'xlpe', solidT: 800, o2Fraction: 0.10 }));
  check('sustained in air', air.d!.sustained, 0.97, 1.0);
  check('out at 10% O2', low.d!.sustained, 0, 0.1);
  // Still pyrolysing though - heat alone does that, no oxygen needed. This is
  // the claim that a hydrocarbon in an inert atmosphere still makes fuel gas.
  check('still pyrolysing with the flame out',
    low.d!.vaporRate / air.d!.vaporRate, 0.95, 1.05, 'x');
  const g = low.rates.flowNodes.get('room')!;
  check('surplus vapour vented instead', (g.dNcg?.FuelVapor ?? 0) > 0 ? 1 : 0, 1, 1);
}

console.log('\n--- Mismatched records fail loudly -----------------------------');
{
  const liquidAsSolid = cableState({ solidT: 700 });
  (liquidAsSolid.thermalNodes.get('tray') as any).combustible = { fuel: 'diesel' };
  try {
    diag(liquidAsSolid);
    console.log('FAIL  a liquid was accepted as a solid combustible');
    failures++;
  } catch { console.log('ok    a liquid cannot be a solid combustible'); }

  // And asking a liquid for pyrolysis kinetics directly
  try {
    pyrolysisRateConstant(DIESEL, 700);
    console.log('FAIL  diesel answered a pyrolysis question');
    failures++;
  } catch { console.log('ok    diesel has no pyrolysis kinetics'); }
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
