/**
 * Checks the spreading law in src/simulation/operators/fuel-pool.ts.
 *
 * The important ones measure emergent behaviour rather than reading constants
 * back: the self-similar exponent of a viscous gravity current, the arrest of
 * a pool onto the floor's roughness, and what standing water does to that.
 */
import { SimulationState, ThermalNode } from '../src/simulation/types';
import { FuelPoolSpreadingRateOperator } from '../src/simulation/operators/fuel-pool';
import { DIESEL, LUBE_OIL, fuelDensity } from '../src/simulation/fuels';

let failures = 0;
function check(what: string, got: number, lo: number, hi: number, unit = '') {
  const ok = got >= lo && got <= hi;
  if (!ok) failures++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(48)} ${got.toPrecision(4)}${unit}` +
    (ok ? '' : `   expected ${lo}..${hi}${unit}`)
  );
}

/** Minimal state holding one pool - no plant, so the law is what is tested. */
function poolState(opts: {
  fuel?: 'diesel' | 'lube-oil';
  mass: number;
  area: number;
  floorArea?: number;
  roughness?: number;
  temperature?: number;
  waterDepth?: number;
}): SimulationState {
  const node = {
    id: 'pool', label: 'Test pool',
    temperature: opts.temperature ?? 293,
    mass: opts.mass,
    specificHeat: 2000, thermalConductivity: 0.12,
    characteristicLength: 0.01, surfaceArea: opts.area,
    heatGeneration: 0, maxTemperature: 2000,
    associatedVesselNode: 'room',
    fuelPool: {
      fuel: opts.fuel ?? 'diesel',
      area: opts.area,
      floorArea: opts.floorArea ?? 1e9,   // effectively unconfined
      floorRoughness: opts.roughness ?? 0,
    },
  } as unknown as ThermalNode;

  // A room node only needs enough shape for nodeLiquidLevel to read it
  const room: any = {
    id: 'room', label: 'Room', isBoundary: false,
    volume: 1000, height: 5, elevation: 0,
    hydraulicDiameter: 10, flowArea: 200,
    fluid: {
      mass: 0, internalEnergy: 0, temperature: 300, pressure: 101325,
      phase: 'vapor', quality: 1,
    },
  };
  if (opts.waterDepth) {
    // Liquid water filling the bottom `waterDepth` of the room's height
    room.fluid.phase = 'two-phase';
    const liquidVolume = (opts.waterDepth / room.height) * room.volume;
    room.fluid.mass = liquidVolume * 1000;
    room.fluid.quality = 0;
    room.waterLevelOverride = opts.waterDepth;
  }

  return {
    time: 0,
    thermalNodes: new Map([['pool', node]]),
    flowNodes: new Map([['room', room]]),
    flowConnections: new Map(),
    convectionConnections: [],
    conductionConnections: [],
    components: { pumps: new Map(), valves: new Map() },
    neutronics: { power: 0, precursorConcentration: 0 },
  } as unknown as SimulationState;
}

/**
 * Integrate the spreading law alone, respecting the operator's own stability
 * limit the way the real solver does. Returns (time, area) samples.
 *
 * Using a fixed dt here instead was wrong and worth recording: a fresh deep
 * spill spreads fast enough that any dt chosen for the late thin-film phase
 * overshoots the early one by orders of magnitude, so the harness, not the
 * physics, decided the answer.
 */
function spread(
  state: SimulationState,
  duration: number,
  maxDt = 1
): Array<{ t: number; area: number }> {
  const op = new FuelPoolSpreadingRateOperator();
  const node = state.thermalNodes.get('pool')!;
  const trace: Array<{ t: number; area: number }> = [];
  let t = 0;
  let guard = 0;
  while (t < duration) {
    if (++guard > 2_000_000) throw new Error('spread() did not converge');
    const rates = op.computeRates(state);
    const r = rates.thermalNodes.get('pool')?.dPoolArea ?? 0;
    if (!(r > 0)) break;   // arrested: nothing more to integrate
    const dt = Math.min(op.getMaxStableDt(state), maxDt, duration - t);
    if (!(dt > 0)) break;
    node.fuelPool!.area = Math.max(0, node.fuelPool!.area + r * dt);
    t += dt;
    trace.push({ t, area: node.fuelPool!.area });
  }
  return trace;
}

/** Area at (or just after) a given time in a trace. */
function areaAt(trace: Array<{ t: number; area: number }>, t: number): number {
  for (const s of trace) if (s.t >= t) return s.area;
  return trace[trace.length - 1].area;
}

console.log('\n--- The self-similar exponent (measured, not assumed) ----------');
// A fixed-volume viscous gravity current has A ~ t^(1/4), hence R ~ t^(1/8).
// Nothing in the operator mentions either exponent: it falls out of
// dA/dt ~ h^3 with h = V/A. Fit the log-log slope over a decade of time.
// Measured late, where the film is thin and viscosity governs - the regime
// the exponent belongs to. A thin start (1 mm over 10 m2) is already there.
// A/t^(1/4) is the asymptote as h -> 0, so it is measured late and its
// APPROACH is checked rather than just its value. The deficit at finite time
// is the inertial term still taking a percent or so of the front speed:
// u_viscous falls as h^3 and u_inertial only as sqrt(h), so viscosity's share
// rises as the film thins and the exponent climbs toward 0.25 from below.
// A measured monotone approach is a much stronger statement than hitting
// 0.25 in one window would be - it says the series chain has the right
// asymptotics, not just the right number somewhere.
{
  const st = poolState({ mass: 8.3, area: 10 });
  const trace = spread(st, 1e7, 2000);
  const slope = (t1: number, t2: number) =>
    Math.log(areaAt(trace, t2) / areaAt(trace, t1)) / Math.log(t2 / t1);
  const early = slope(1e3, 1e4);
  const late = slope(1e6, 1e7);
  check('area exponent, late window (theory 0.25)', late, 0.240, 0.260);
  check('radius exponent, late window (theory 0.125)', late / 2, 0.120, 0.130);
  // Rises from ~0.19 to ~0.249 over four decades of time
  check('exponent rises toward the asymptote', late - early, 0.01, 0.10);
  check('...and is below it throughout', late < 0.25 ? 1 : 0, 1, 1);
}

console.log('\n--- Deep release is inertial, not viscous ----------------------');
// The regime that made the thin-film law return 1e7 m2/s. The front must now
// run at a few m/s - a dam break, which is what a burst tank actually is.
{
  const op = new FuelPoolSpreadingRateOperator();
  const st = poolState({ mass: 500, area: 0.5 });
  const rate = op.computeRates(st).thermalNodes.get('pool')!.dPoolArea!;
  const d = op.diagnostics.get('pool')!;
  check('depth of a fresh 500 kg spill', d.depth, 1.0, 1.4, ' m');
  // dA/dt = 2 pi R u, so u = rate/(2 pi R)
  const radius = Math.sqrt(d.area / Math.PI);
  check('front speed (Froude-limited, not 1e3 m/s)', rate / (2 * Math.PI * radius), 2, 6, ' m/s');
  // And the viscous branch alone would have been absurd, which is the point
  const rhoD = fuelDensity(DIESEL, 293);
  const uVisc = rhoD * 9.80665 * d.depth ** 3 / (3 * 3.5e-3 * radius);
  check('viscous branch alone would give', uVisc, 1e6, 1e12, ' m/s');
}

console.log('\n--- Thin-film limit: depth cubed, radius cancelling -------------');
// These are claims about the VISCOUS asymptote, so they are measured where
// it holds - a 1 mm film, where u_viscous is ~1% of the inertial speed.
// (At 1 cm the inertial term is already dominant and the radius does not
// cancel, which is the series chain doing its job rather than a failure.)
{
  const op = new FuelPoolSpreadingRateOperator();
  const rho = fuelDensity(DIESEL, 293);
  const depth = 1e-3;
  const small = poolState({ mass: rho * depth * 1, area: 1 });
  const large = poolState({ mass: rho * depth * 100, area: 100 });
  const rSmall = op.computeRates(small).thermalNodes.get('pool')!.dPoolArea!;
  const rLarge = op.computeRates(large).thermalNodes.get('pool')!.dPoolArea!;
  check('same depth, 100x area: rate ratio', rLarge / rSmall, 0.98, 1.03, 'x');
  // Doubling the depth must multiply the rate by ~8 (slightly under, since
  // the inertial term grows as sqrt and takes a little of the increase)
  const deep = poolState({ mass: rho * 2 * depth * 1, area: 1 });
  const rDeep = op.computeRates(deep).thermalNodes.get('pool')!.dPoolArea!;
  check('double depth: rate ratio (theory 8)', rDeep / rSmall, 7.3, 8.05, 'x');
}

console.log('\n--- Viscosity sets the pace ------------------------------------');
// Lube oil is ~12x more viscous than diesel at 20 C, so it must spread
// ~12x slower at equal depth. This is the behaviour that makes a lube-oil
// spill a small deep pool and a diesel spill a wide shallow one.
{
  const op = new FuelPoolSpreadingRateOperator();
  const d = poolState({ fuel: 'diesel', mass: fuelDensity(DIESEL, 293) * 1e-3, area: 1 });
  const l = poolState({ fuel: 'lube-oil', mass: fuelDensity(LUBE_OIL, 293) * 1e-3, area: 1 });
  const rd = op.computeRates(d).thermalNodes.get('pool')!.dPoolArea!;
  const rl = op.computeRates(l).thermalNodes.get('pool')!.dPoolArea!;
  check('diesel spreads faster than lube oil by', rd / rl, 5, 30, 'x');
  // Heating thins oil sharply - a hot spill spreads far more than a cold one
  const hot = poolState({ fuel: 'lube-oil', mass: fuelDensity(LUBE_OIL, 293) * 1e-3, area: 1, temperature: 420 });
  const rHot = op.computeRates(hot).thermalNodes.get('pool')!.dPoolArea!;
  check('hot (420 K) lube oil vs cold, rate ratio', rHot / rl, 8, 60, 'x');
}

console.log('\n--- Arrest on the floor roughness (no clamp) -------------------');
// A 1 mm-rough floor must stop the pool at ~1 mm deep, smoothly, and the
// final area must be close to mass/(rho * roughness).
{
  const mass = 20;
  const roughness = 1e-3;
  const st = poolState({ mass, area: 0.1, roughness });
  spread(st, 1e6, 1000);
  const area = st.thermalNodes.get('pool')!.fuelPool!.area;
  const rho = fuelDensity(DIESEL, 293);
  const areaIfAtRoughness = mass / (rho * roughness);
  check('final area / (mass/rho/roughness)', area / areaIfAtRoughness, 0.90, 1.0, 'x');
  check('final depth vs roughness', (mass / (rho * area)) / roughness, 1.0, 1.12, 'x');
  // The approach must be asymptotic, not a stop: the rate stays positive
  // and shrinking rather than hitting zero at a threshold.
  const op = new FuelPoolSpreadingRateOperator();
  const r = op.computeRates(st).thermalNodes.get('pool')?.dPoolArea ?? 0;
  check('rate still positive at arrest (asymptotic)', r > 0 ? 1 : 0, 1, 1);
  check('...but tiny compared with the start', r, 0, 1e-3, ' m2/s');
}

console.log('\n--- A smooth tray lets the same spill run further ---------------');
{
  const mass = 20;
  const rough = poolState({ mass, area: 0.1, roughness: 2e-3 });
  const smooth = poolState({ mass, area: 0.1, roughness: 2e-4 });
  spread(rough, 1e6, 1000);
  spread(smooth, 1e6, 1000);
  const aRough = rough.thermalNodes.get('pool')!.fuelPool!.area;
  const aSmooth = smooth.thermalNodes.get('pool')!.fuelPool!.area;
  const rho = fuelDensity(DIESEL, 293);
  // Arrest area goes as mass/(rho*roughness), so the asymptotic ratio is 10.
  // At any finite time it is below that, and not because of sloppiness: the
  // smoother floor is heading for a 10x larger footprint driven by a 10x
  // smaller retained depth, so it takes far longer to get there. Checked
  // against each pool's OWN analytic arrest area, which is the claim that
  // actually matters.
  check('rough floor: fraction of its arrest area',
    aRough / (mass / (rho * 2e-3)), 0.90, 1.0, 'x');
  check('smooth floor: fraction of its arrest area (still en route)',
    aSmooth / (mass / (rho * 2e-4)), 0.4, 1.0, 'x');
  check('smoother floor gives the larger footprint', aSmooth / aRough, 4, 10.5, 'x');
}

console.log('\n--- Water drowns the roughness (the sprinkler case) ------------');
// Standing water fills the floor texture, so the fuel floats and keeps
// spreading. Same spill, same floor, water present - must run much further.
{
  const mass = 20;
  const roughness = 1e-3;
  const dry = poolState({ mass, area: 0.1, roughness });
  const wet = poolState({ mass, area: 0.1, roughness, waterDepth: 0.02 });
  spread(dry, 1e5, 100);
  spread(wet, 1e5, 100);
  const aDry = dry.thermalNodes.get('pool')!.fuelPool!.area;
  const aWet = wet.thermalNodes.get('pool')!.fuelPool!.area;
  check('water present: footprint vs dry floor', aWet / aDry, 1.5, 1e6, 'x');
  const op = new FuelPoolSpreadingRateOperator();
  op.computeRates(wet);
  const d = op.diagnostics.get('pool')!;
  check('retained depth with 20 mm of water', d.retainedDepth, 0, 0, ' m');
  check('water depth seen by the pool', d.waterDepth, 0.019, 0.021, ' m');
}

console.log('\n--- Confinement by the floor -----------------------------------');
// A big spill on a small floor must fill it and stop, not run past the wall.
{
  const st = poolState({ mass: 500, area: 0.5, floorArea: 20 });
  spread(st, 1e5, 10);
  const pool = st.thermalNodes.get('pool')!.fuelPool!;
  check('area / floorArea after a large spill', pool.area / pool.floorArea, 0.95, 1.0, 'x');
  check('never exceeds the floor', pool.area <= pool.floorArea ? 1 : 0, 1, 1);
  // Confined, it must now be DEEP rather than wide - the real consequence
  const depth = st.thermalNodes.get('pool')!.mass / (fuelDensity(DIESEL, 293) * pool.area);
  check('depth once confined', depth, 0.02, 0.05, ' m');
}

console.log('\n--- Loud failures ----------------------------------------------');
{
  const noFloor = poolState({ mass: 10, area: 1, floorArea: 0 });
  try {
    new FuelPoolSpreadingRateOperator().computeRates(noFloor);
    console.log('FAIL  a pool with no floor was accepted');
    failures++;
  } catch { console.log('ok    a pool with floorArea=0 fails loudly'); }

  const solid = poolState({ mass: 10, area: 1 });
  (solid.thermalNodes.get('pool')!.fuelPool as any).fuel = 'xlpe';
  try {
    new FuelPoolSpreadingRateOperator().computeRates(solid);
    console.log('FAIL  a solid fuel was allowed to pool');
    failures++;
  } catch { console.log('ok    a solid fuel cannot form a pool'); }

  const unknown = poolState({ mass: 10, area: 1 });
  (unknown.thermalNodes.get('pool')!.fuelPool as any).fuel = 'kerosene';
  try {
    new FuelPoolSpreadingRateOperator().computeRates(unknown);
    console.log('FAIL  an unknown fuel key was accepted');
    failures++;
  } catch { console.log('ok    an unknown fuel key fails loudly'); }
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
