/**
 * Per-class fission product release (src/simulation/fission-products.ts and
 * FissionProductReleaseOperator): the ORNL-Booth grain-diffusion curve, what
 * each class does on its own stretch of it, the gap release as the cladding
 * opens, and what a save from before the classes existed comes back as.
 *
 *   npx tsx scripts/test-fp-release.ts
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import {
  deserializeSimulationState, mapAwareReplacer, mapAwareReviver, serializeSimulationState,
} from '../src/simulation/serialization';
import {
  BOOTH_GAP, CLASS_SCALE, CORE_MOL_PER_W, FP_SPECIES, GAP_BEARING, boothFraction, boothProgressAt,
  boothRate, boothShedding, boothSlope, coreInventory, fpAerosolMass, fpTotal,
} from '../src/simulation/fission-products';
import { NOBLE_MOL_PER_W } from '../src/simulation/release-log';
import { GAS_PROPERTIES } from '../src/simulation/gas-properties';
import {
  HeatGenerationRateOperator, effectiveSurfaceAreas, nodeHeatCapacity,
} from '../src/simulation/operators/rate-operators';

const near = (a: number, b: number, what: string, tol = 1e-6) =>
  assert(Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b)),
    `${what}: ${a.toExponential(4)} against ${b.toExponential(4)}`);
const between = (x: number, lo: number, hi: number, what: string) =>
  assert(x >= lo && x <= hi, `${what}: ${x.toExponential(4)}, not ${lo.toExponential(3)} to ${hi.toExponential(3)}`);

// --- The curve itself -------------------------------------------------------

test('the two halves of the Booth curve meet where they are joined', () => {
  const join = 1 / Math.PI ** 2;
  const below = boothFraction(join * (1 - 1e-9)), above = boothFraction(join * (1 + 1e-9));
  // The short-time and long-time series are each exact in their own limit and
  // neither is exact at the join, so the standard form steps by a third of a
  // percent there. It is a step in three quarters of the inventory released,
  // long after anything an accident turns on.
  near(below, above, 'F across the join', 4e-3);
  near(boothSlope(join * (1 - 1e-9)), boothSlope(join * (1 + 1e-9)), 'F\' across the join', 0.05);
  // Each half is the series it is supposed to be
  near(boothFraction(1e-4), 6 * Math.sqrt(1e-4 / Math.PI) - 3e-4, 'the short-time form');
  near(boothFraction(2), 1 - 6 / Math.PI ** 2 * Math.exp(-2 * Math.PI ** 2), 'the long-time form');
  assert(boothFraction(10) <= 1 && boothFraction(10) > 0.999, 'it ends at all of it');
});

test('a core starts where a twentieth of it has already diffused out', () => {
  near(boothFraction(BOOTH_GAP), 0.05, 'the gap share', 1e-9);
  near(boothProgressAt(0.05), BOOTH_GAP, 'and the inverse agrees', 1e-6);
  for (const f of [0.1, 0.3, 0.5, 0.9]) {
    near(boothFraction(boothProgressAt(f)), f, `the inverse at ${f}`, 1e-6);
  }
  assert(boothProgressAt(0.01) === BOOTH_GAP, 'nothing before the gap');
});

test('the shedding rate is what keeps the fuel on the curve', () => {
  // Integrating -N * shedding(x) dx from the gap must leave exactly what the
  // cumulative curve says is left: this is the identity the operator leans on
  // so that relocated fuel and newly failed particles can share one ledger.
  let held = 1, x = BOOTH_GAP;
  const dx = 1e-7;
  for (let i = 0; i < 20000; i++) {
    const k1 = boothShedding(x), k2 = boothShedding(x + dx / 2), k4 = boothShedding(x + dx);
    held *= Math.exp(-(k1 + 4 * k2 + k4) / 6 * dx);
    x += dx;
  }
  near(held, (1 - boothFraction(x)) / (1 - boothFraction(BOOTH_GAP)), 'what is left after integrating', 1e-5);
  between(boothShedding(5), Math.PI ** 2 * 0.99, Math.PI ** 2 * 1.01, 'and it tends to pi^2');
});

test('release against temperature is the calibration the old model was fitted to', () => {
  /** Fraction of a class gone after `seconds` at `T`, from a fresh core. */
  const gone = (T: number, seconds: number, scale = 1) => {
    const x = BOOTH_GAP + scale * boothRate(T) * seconds;
    return (boothFraction(x) - 0.05) / 0.95;
  };
  // Grain diffusion starts in earnest between 1800 and 2400 K, which is where
  // MELCOR puts it and where the rod tests find it. The Arrhenius fit this
  // replaces gave about 1% in 20 minutes at 1600 K; Booth gives a tenth of
  // that, and makes up the difference above 1900 K.
  between(gone(1600, 1200), 5e-4, 5e-3, '1600 K in 20 minutes');
  between(gone(1800, 1200), 0.015, 0.04, '1800 K in 20 minutes');
  between(gone(2000, 1200), 0.10, 0.22, '2000 K in 20 minutes');
  between(gone(2200, 1380), 0.45, 0.55, 'half of it at 2200 K in 23 minutes');
  assert(gone(2400, 1200) > 0.8, '2400 K in 20 minutes');
  assert(gone(1300, 86400) < 1e-3, 'a day at 1300 K is nothing');
  // A slow class barely moves off the gap, where the curve is steepest, so
  // what comes out of it is its diffusivity scale times that slope - tenths of
  // a percent for the noble metals, parts per million for cerium, which is the
  // order of the late in-vessel release NUREG-1465 gives them.
  between(gone(2000, 1200, CLASS_SCALE.Ru), 1e-4, 1e-2, 'the noble metals at 2000 K');
  between(gone(2500, 3600, CLASS_SCALE.Ce), 1e-7, 1e-4, 'and cerium stays put');
});

test('the classes come out in the order the accident literature puts them', () => {
  const order = ['Xe', 'Cs', 'I', 'Te', 'Ag', 'Ru', 'BaSr', 'Ce', 'La'] as const;
  for (let i = 1; i < order.length; i++) {
    assert(CLASS_SCALE[order[i]] <= CLASS_SCALE[order[i - 1]],
      `${order[i]} (${CLASS_SCALE[order[i]]}) should not outrun ${order[i - 1]} (${CLASS_SCALE[order[i - 1]]})`);
  }
  near(CLASS_SCALE.Xe, CLASS_SCALE.Cs, 'the noble gas and caesium share a rate');
  assert(FP_SPECIES.every(s => CLASS_SCALE[s] > 0), 'every class has a rate');
  assert(FP_SPECIES.filter(s => GAP_BEARING[s]).join() === 'Xe,I,Cs',
    'only the classes with a gap inventory get a gap release');
});

// --- What a core holds ------------------------------------------------------

test('the inventory is what the noble gas figure says it is', () => {
  const core = coreInventory(3412e6);
  near(core.Xe!, NOBLE_MOL_PER_W * 3412e6, 'the noble gas the consequence model reads power back off');
  near(fpTotal(coreInventory(1e9, 0.25)), fpTotal(coreInventory(1e9)) / 4, 'a quarter of a core');
  // The table is fission yield times the chain's share that is still there at
  // equilibrium, so the classes sit in the ratio the yields put them in: a lot
  // of caesium, little iodine (five half-lives of I-131 is a week), and more
  // moles of the refractories than of anything volatile.
  between(core.Cs! / 3.412, 300, 550, 'mol of caesium per GWt');
  between(core.I! / 3.412, 15, 45, 'mol of iodine per GWt');
  assert(core.La! > core.Cs! && core.Ce! > core.Cs!, 'the refractories outnumber the volatiles');
  // The aerosol is mostly the refractories by mass, which is why release
  // fractions and not mass are what the dose model reads
  const mass = fpAerosolMass(core);
  // A few percent of a hundred tonnes of heavy metal, which is what a third of
  // a fuel life of fissions comes to
  between(mass, 1000, 4000, 'kg of fission product aerosol in a 3.4 GWt core');
  near(mass, FP_SPECIES.filter(s => s !== 'Xe')
    .reduce((kg, s) => kg + core[s]! * GAS_PROPERTIES[s].molecularWeight, 0), 'weighed class by class');
  assert(core.Ag! < core.Cs! / 100, 'silver is a trace, being a control rod and not a fission product');
  for (const s of FP_SPECIES) assert(CORE_MOL_PER_W[s] > 0, `${s} has an inventory`);
});

// --- What a save from before the classes comes back as -----------------------

test('a save from before the classes keeps the share it had let go of', () => {
  const s = buildSimFromFile('src/presets/pwr.json');
  const saved = JSON.parse(JSON.stringify(serializeSimulationState(s.state), mapAwareReplacer),
    mapAwareReviver) as Record<string, unknown>;
  const nodes = saved.thermalNodes as Array<[string, Record<string, any>]>;
  const entry = nodes.find(([, n]) => n.fissionProducts?.initial);
  assert(entry !== undefined, 'the preset should have a fuel node with an inventory');
  const [, node] = entry!;
  const n0 = node.fissionProducts.initial.Xe as number;
  const v0 = node.fissionProducts.initial.Cs as number;
  // What that node looked like when the fuel held one noble pool and one
  // lumped volatile: half the gas gone, a fifth of the volatiles
  node.fissionProducts = {
    nobleGas: n0 / 2, volatile: 0.8 * v0, initialNobleGas: n0, initialVolatile: v0,
    associatedCoolantNode: node.fissionProducts.associatedCoolantNode,
  };
  (saved.releaseLog as Record<string, any>) = {
    binLength: 600, startedAt: 0, priorPower: 0, binStart: 0, lastPower: 0, fissionEnergy: 0,
    open: [], segments: [],
    sources: [{ coolingAge: null, initialNoble: n0, initialVolatile: v0 }],
    history: [{ start: 0, end: 600, power: 0, noble: [n0 / 2], volatile: [0.2 * v0] }],
  };

  const back = deserializeSimulationState(saved);
  const fp = back.thermalNodes.get(entry![0])!.fissionProducts!;
  assert(!('nobleGas' in fp) && !('initialVolatile' in fp), 'the two old pools are gone');
  near(fp.initial!.Xe!, n0, 'the noble gas inventory is what it was');
  near(fp.inventory.Xe!, n0 / 2, 'and half of it is still in the fuel');
  near(fp.inventory.Cs! / fp.initial!.Cs!, 0.8, 'so is four fifths of the caesium');
  near(fp.inventory.Ru! / fp.initial!.Ru!, 0.8, 'and of the classes the old save never had');
  assert(fp.initial!.Te! > 0 && fp.initial!.La! > 0, 'which now have an inventory of their own');
  near(fp.booth!, boothProgressAt(0.2), 'the curve carries on from what has gone');

  const log = back.releaseLog!;
  near(log.sources[0].initial.Xe!, n0, 'the log knows what the core started with');
  near(log.history[0].gone.Xe[0], n0 / 2, 'and what it had let go of');
  near(log.history[0].gone.Cs[0], 0.2 * log.sources[0].initial.Cs!, 'class by class');
  near(log.history[0].gone.Ce[0], 0.2 * log.sources[0].initial.Ce!, 'the refractories included');
});

test('decay heat from plated-out fission products heats what they are lying on', () => {
  // Half the volatiles out of the fuel, all of them in one dry room: a
  // quarter still airborne, three quarters plated on its walls. The escaped
  // decay heat has to split the same way - the gas gets the quarter it is
  // carrying and the walls the rest - and none of it may go missing.
  const s = buildSimFromFile('src/presets/pwr.json');
  const st = s.state;
  const fuelEntry = [...st.thermalNodes].find(([, n]) => n.fissionProducts?.initial);
  assert(fuelEntry !== undefined, 'the preset should have a fuel node with an inventory');
  const fuel = fuelEntry![1];
  const fp = fuel.fissionProducts!;
  fp.inventory = Object.fromEntries(
    Object.entries(fp.initial!).map(([sp, n]) => [sp, (n as number) / 2]));
  st.neutronics.decayHeatPools = st.neutronics.decayHeatPools!.map(() => 1e6);

  // A room with walls and no water in it, and nothing else holding aerosol
  for (const node of st.flowNodes.values()) node.deposited = undefined;
  const room = [...st.flowNodes.values()].find(n => !n.isBoundary
    && st.convectionConnections.some(c => c.flowNodeId === n.id
      && effectiveSurfaceAreas(c, n).vaporArea > 0 && effectiveSurfaceAreas(c, n).liquidArea === 0));
  assert(room !== undefined, 'the preset should have a dry room with walls');
  for (const other of st.flowNodes.values()) {
    other.fluid.ncg = { ...other.fluid.ncg!, Xe: 0, Cs: 0, I: 0 };
  }
  const airborne = 1, plated = 3;
  room!.fluid.ncg = { ...room!.fluid.ncg!, Cs: airborne };
  room!.deposited = { ...room!.fluid.ncg!, Cs: plated, AeroN: 0 };
  st.environmentalRelease = undefined;

  const rates = new HeatGenerationRateOperator().computeRates(st);
  const toGas = rates.flowNodes.get(room!.id)?.dEnergy ?? 0;
  let toWalls = 0;
  for (const conn of st.convectionConnections) {
    if (conn.flowNodeId !== room!.id) continue;
    const w = rates.thermalNodes.get(conn.thermalNodeId);
    if (w) toWalls += w.dTemperature * nodeHeatCapacity(st.thermalNodes.get(conn.thermalNodeId)!);
  }
  console.log(`    escaped decay heat in ${room!.id}: ${(toGas / 1e3).toFixed(1)} kW to the gas, ` +
    `${(toWalls / 1e3).toFixed(1)} kW to the walls`);
  assert(toGas > 0 && toWalls > 0, 'both the gas and its walls should be warmed');
  near(toGas / (toGas + toWalls), airborne / (airborne + plated),
    'the gas gets the share it is carrying', 1e-6);
  // The fuel gives up the same heat either way: plating out moves where it
  // lands, not how much leaves.
  const wasFuel = rates.thermalNodes.get(fuelEntry![0])!.dTemperature;
  room!.deposited = undefined;
  room!.fluid.ncg = { ...room!.fluid.ncg!, Cs: airborne + plated };
  const all = new HeatGenerationRateOperator().computeRates(st);
  near(all.flowNodes.get(room!.id)!.dEnergy, toGas + toWalls,
    'all of it reaches the gas when none of it has plated out', 1e-9);
  near(all.thermalNodes.get(fuelEntry![0])!.dTemperature, wasFuel,
    'and the fuel keeps the same share either way', 1e-9);
});

report('fission product release');
