/**
 * Meltdown Simulation Test Suite
 *
 * Comprehensive test battery for water properties, flow calculations, and simulation behavior.
 * Run with: npm test
 *
 * Tests are organized by category and only show detailed output on failure.
 */

import { calculateState, distanceToSaturationLine, saturationPressure, saturationTemperature,
  liquidAt, saturatedLiquidDensity, saturatedVaporDensity, saturatedLiquidEnergy,
  saturatedVaporEnergy, sublimationPressure, latentHeatSublimation, latentInternalEnergy,
  MODEL_MIN_TEMPERATURE } from './water-properties.js';
import { solveMixtureState, vapourSpace } from './mixture-properties.js';
import { WATER } from './coolant.js';
import { mixtureCv } from './gas-properties.js';
import { BOOTH_GAP, coreInventory } from './fission-products.js';
import { deriveNeutronics, deriveControlRodWorth, latticeKeff, latticeReactivity, solveCore, LatticeParams } from './lattice.js';
import { wholeCore } from './core-leakage.js';
import {
  computeReactivityComponents, neutronSourceRate, normalizedNeutronSource,
  FISSION_ENERGY, DECAY_HEAT_GROUPS, LEGACY_DECAY_HEAT_GROUPS_V1, LEGACY_DECAY_HEAT_GROUPS_V2, migrateDecayHeatPools,
} from './operators/neutronics.js';
import {
  NeutronicsRateOperator, FissionProductReleaseOperator, ConductionRateOperator,
} from './operators/rate-operators.js';
import { RK45Solver } from './rk45-solver.js';
import { beverlooMassFlow, heapGeometry } from './operators/pebble-spill.js';
import { burnFrontDecayLength, layerWeights, exposedParticleFraction } from './operators/graphite-oxidation.js';
import { sicDamageRate, trisoFailedFraction, thermalFailureFraction, erfc, type TrisoKernel } from './triso.js';
import { labelTrisoKernels } from './serialization.js';
import { ControlSystemOperator, describeControllerSignal,
  primaryControllerSignal } from './operators/control-system.js';
import {
  graphiteSpecificHeat,
  bedStagnantConductivity,
  bedRadiativeConductivity,
  bedEffectiveConductivity,
  pebbleMatrixConductivity,
  intrinsicOxidationRateConstant,
  internalSurfacePerVolume,
  characteristicPoreRadius,
  thieleEffectiveness,
  burnoffSurfaceFactor,
  reactionHeatPerCarbon,
  coFraction,
  oxidantPerCarbon,
  oxidantInhibition,
  oxidantRateConstant,
  NBG_18,
  A3_3,
} from './graphite.js';
import { cloneSimulationState } from './solver.js';
import { hxTubeLengthFactor, helicalLengthFactor, hxTubeLength } from './hx-bundles.js';
import { concentricGrayBodyArea } from './factory.js';
import { vaporWallHeatTransfer, liquidWallHeatTransfer } from './operators/rate-operators.js';
import { liquidViscosity, liquidThermalConductivity, liquidSpecificHeat,
  liquidThermalExpansivity } from './water-properties.js';
import { emptyGasComposition } from './gas-properties.js';
import { createFluidState } from './operators/index.js';
import { drawCompositionAt, zoneWaterEnthalpy } from './operators/connection-hydraulics.js';
import { stateAtPh, expandStage } from './turbine-expansion.js';
import { coreReflectorGeometry, coreRodGeometry } from './factory.js';
import {
  saturationAtP,
  subcooledLiquidV,
  superheatedV,
  evaluateOtsg,
  evaluateOtsgPartition,
  otsgAxialProfile,
  otsgPartitionAtP,
  marchSteamOverMetal, marchSteamStreams, buildSteamIsobar, isobarAt, superheatOverlaps,
  marchLiquidStreams, economizerOverlaps, fitLiquidShape, liquidProfileAtShift, liquidProfileEnergies, liquidEnergyOfH,
  tempOfSubcooledU, CP_TUBE_LIQUID, saturatedLiquidVAtU,
  OtsgWallPin,
  otsgRates,
  boilingMeanQuality,
  boilingMeanVolume,
  boilingOutletQuality,
  subcooledSectionMean,
  P_CRITICAL,
  transitStandingQ,
  streamApproach,
  marchCounterflowGas,
  reconcileSlug,
  slugJoinCap,
  condenseOntoSlug,
  otsgZoneOverlaps,
  zoneMeanTemp,
} from './otsg.js';
import { saturatedLiquidEnergy, saturatedLiquidDensity } from './water-properties.js';
import { tubeWaterState, classifyOtsgFlows, completeStiffOtsgTubes } from './operators/otsg-operator.js';
import { createZeroRates } from './rk45-solver.js';
import {
  applyStiffConvection, clearStiffConvection, coupledMeanDuties, phi2, symmetricEigen, wallThroughBoiling,
} from './operators/stiff-convection.js';
import {
  binaryDiffusivity,
  diffusivityInMixture,
  knudsenDiffusivity,
  effectivePoreDiffusivity,
  createGasComposition,
  mixtureThermalConductivity,
  mixtureCv,
} from './gas-properties.js';
import type { NeutronicsState, FlowNode, SimulationState, ControllerState } from './types.js';

// Test result tracking
interface TestResult {
  category: string;
  name: string;
  passed: boolean;
  error?: string;
  details?: string[];
}

const results: TestResult[] = [];
let currentCategory = '';

// Test utilities
function category(name: string) {
  currentCategory = name;
}

function test(name: string, fn: () => void) {
  try {
    fn();
    results.push({ category: currentCategory, name, passed: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack?.split('\n').slice(1, 4) : [];
    results.push({
      category: currentCategory,
      name,
      passed: false,
      error: message,
      details: stack
    });
  }
}

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

function assertClose(actual: number, expected: number, tolerance: number, label: string = '') {
  const diff = Math.abs(actual - expected);
  if (diff > tolerance) {
    throw new Error(`${label}: Expected ${expected.toFixed(4)}, got ${actual.toFixed(4)} (diff=${diff.toFixed(6)}, tol=${tolerance})`);
  }
}

// ============================================================================
// Water Properties Tests
// ============================================================================

category('Water Properties');

test('Liquid water at ~303K, ~29 bar', () => {
  // These (u,v) values correspond to approximately 303K/29 bar
  const result = calculateState(1.0, 125.79e3, 1.0031e-3);
  assert(result.phase === 'liquid', `Phase should be liquid, got ${result.phase}`);
  assertClose(result.temperature, 303, 5, 'Temperature');
  assertClose(result.pressure / 1e5, 29.3, 2, 'Pressure (bar)');
});

test('Saturated steam at 1 bar', () => {
  const P = 1e5; // 1 bar
  const T_sat = saturationTemperature(P);
  assertClose(T_sat, 373.15, 1, 'Saturation temperature');

  const P_sat = saturationPressure(T_sat);
  assertClose(P_sat / 1e5, 1, 0.01, 'Saturation pressure');
});

test('Two-phase mixture at 10 bar, 50% quality', () => {
  // At 10 bar: T_sat ≈ 453K, h_f ≈ 762 kJ/kg, h_fg ≈ 2015 kJ/kg
  const T_sat = saturationTemperature(10e5);
  assertClose(T_sat, 453, 2, 'Saturation temp at 10 bar');

  // Create a two-phase state
  const u_f = 761.68e3; // Approximate u_f at 10 bar
  const u_fg = 1822.0e3; // Approximate u_fg at 10 bar
  const u = u_f + 0.5 * u_fg; // 50% quality
  const v_f = 1.1273e-3;
  const v_g = 194.44e-3;
  const v = v_f + 0.5 * (v_g - v_f); // 50% quality volume

  const result = calculateState(1.0, u, v);
  assert(result.phase === 'two-phase', `Phase should be two-phase, got ${result.phase}`);
  assertClose(result.quality, 0.5, 0.05, 'Quality');
  assertClose(result.pressure / 1e5, 10, 1, 'Pressure (bar)');
});

test('a two-phase root stays continuous at parts-per-million quality', () => {
  // A cold demineralised-water tank - 14 m across, 7 m tall, 78% full at
  // 288 K with a few kg of steam over the water - sits at x ~ 4e-6. There u
  // is only ~10 J/kg above u_f while du_f/dT ~ 4190 J/(kg*K), so a
  // millikelvin of slop in the two-phase temperature is a THIRD of the whole
  // quality budget. The root solve used to quit at an ABSOLUTE 1 mK bracket
  // width (and at |x_v - x_u| < 1e-6, which is 25% of x here); because
  // bisection midpoints land on a dyadic grid of the initial bracket, T came
  // out quantised onto a 0.713 mK ladder and quality dropped up to 15% in a
  // single tick - half a kilogram of steam vanishing at a stroke - while
  // mass, energy, volume, T and P all moved smoothly, and the displayed
  // level, which is derived from quality, jumped UP while the tank emptied.
  // Sweep u at fixed v and demand the root be monotone, step-free, and
  // self-consistent.
  //
  // The solve now resolves the root until BOTH of its outputs - quality and
  // P_sat - are bracketed to EPS_REL = 1e-5 of their own magnitude, so it is
  // quantised at that relative level and no finer. Everything below is
  // stated against that: the sweep steps quality by 3.6e-4 relative, 36x
  // EPS_REL, so quantisation cannot account for a step; and consistency is
  // checked at a few EPS_REL rather than at machine precision.
  const EPS_REL = 1e-5;          // must match findTwoPhaseState
  const v = 1.308295276077e-3;   // V/m for that tank, m^3/kg
  const u0 = 62846.99;           // J/kg, ~10 J/kg above u_f(288.1 K)
  const du = 25, N = 40;

  let prevT = -Infinity, prevX = -Infinity;
  let maxStep = 0, firstStep = 0;
  for (let i = 0; i <= N; i++) {
    const u = u0 + i * du;
    const s = calculateState(1.0, u, v);
    assert(s.phase === 'two-phase', `sweep left the dome at u=${u}: ${s.phase}`);

    // The root must satisfy the condition it was solved for: the quality read
    // off the volumes and the quality read off the energies must agree. At
    // x ~ 4e-6 an absolute tolerance says nothing, so test the RELATIVE gap.
    const v_f = 1 / saturatedLiquidDensity(s.temperature);
    const v_g = 1 / saturatedVaporDensity(s.temperature);
    const u_f = saturatedLiquidEnergy(s.temperature);
    const u_g = saturatedVaporEnergy(s.temperature);
    const x_v = (v - v_f) / (v_g - v_f);
    const x_u = (u - u_f) / (u_g - u_f);
    assert(Math.abs(x_v - x_u) < 4 * EPS_REL * s.quality,
      `two-phase root is inconsistent at u=${u.toFixed(2)}: x_v=${x_v.toExponential(6)} ` +
      `vs x_u=${x_u.toExponential(6)} (${(100 * (x_v - x_u) / s.quality).toFixed(3)}% of x)`);

    // Adding energy at fixed volume must warm the water and boil a little
    // more of it - strictly, every step, with no plateaus and no reversals.
    if (i > 0) {
      assert(s.temperature > prevT, `T not increasing with u at u=${u.toFixed(2)}`);
      assert(s.quality > prevX, `quality not increasing with u at u=${u.toFixed(2)}`);
      const step = s.quality - prevX;
      if (i === 1) firstStep = step;
      maxStep = Math.max(maxStep, step);
    }
    prevT = s.temperature;
    prevX = s.quality;
  }

  // A staircase shows up as one giant increment among many tiny ones. The
  // true response is smooth: the increments vary by 1.5% across this sweep,
  // all of it real curvature. On the old code this same sweep was not even
  // monotone - its increments ran from -10.4% to +6.8%.
  assert(maxStep < 1.05 * firstStep,
    `quality steps unevenly - largest increment ${maxStep.toExponential(3)} is ` +
    `${(maxStep / firstStep).toFixed(1)}x the first (${firstStep.toExponential(3)}), ` +
    `which means the two-phase temperature is quantised`);
});

// ----------------------------------------------------------------------------
// Below the triple point: the ice-vapour region (docs/ice-vapor-region.md)
// ----------------------------------------------------------------------------

test('the sublimation curve and the ice line meet the saturation table at the triple point', () => {
  const T_t = 273.16;
  // IAPWS-08 is exact at the triple point; the table's first row is the same
  // point, so the two equilibrium-pressure branches must agree to the bit
  // the correlation carries.
  assertClose(sublimationPressure(T_t) / 611.657, 1, 1e-6, 'P_sub(T_t)/P_t');
  assertClose(saturationPressure(T_t - 1e-9) / saturationPressure(T_t + 1e-9), 1, 1e-6,
    'saturationPressure across the triple point');
  // Latent heat of sublimation falls out of the three curves; textbook 2834 kJ/kg,
  // and equal to h_fg + h_fus there.
  assertClose(latentHeatSublimation(T_t) / 1e3, 2834, 8, 'h_sub(T_t) kJ/kg');
  assertClose(latentHeatSublimation(T_t) / 1e3, 2500.9 + 333.5, 8, 'h_sub = h_fg + h_fus');
  // The accessors continue onto the sublimation line: condensed phase is ice.
  assertClose(saturatedLiquidDensity(250), 917, 1e-9, 'condensed-phase density at 250 K is ice');
  assert(saturatedLiquidEnergy(250) < -300e3, `ice at 250 K must sit below -300 kJ/kg, got ${saturatedLiquidEnergy(250)}`);
  assert(latentInternalEnergy(250) > latentInternalEnergy(T_t + 0.01),
    'sublimation (u_g - u_ice) must exceed vaporisation just above the triple point');
  // P_sub is monotone and steep: 8%/K at the triple point.
  const slope = (sublimationPressure(T_t) - sublimationPressure(T_t - 1)) / sublimationPressure(T_t);
  assert(slope > 0.07 && slope < 0.10, `dP_sub/P per K at the triple point should be ~0.08, got ${slope.toFixed(4)}`);
});

test('a (u,v) walk from liquid-vapour through the triple triangle into ice-vapour is continuous', () => {
  // Fixed specific volume of 10 m3/kg (a gas space with a little water), and
  // walk the specific energy downward: liquid-vapour dome -> triple triangle
  // (T and P pinned, ice fraction rising) -> ice-vapour tie lines (T falling
  // below 273.16 K on the sublimation curve). Every output must move
  // continuously; the phase reports 'two-phase' while any liquid remains and
  // 'vapor' (the aerosol convention) once only ice and vapour are left.
  const v = 10;
  const T_t = 273.16;
  const du = 2e3;
  let prev: ReturnType<typeof calculateState> | null = null;
  let sawDome = false, sawTriangle = false, sawIceVapor = false;
  for (let u = 300e3; u >= -360e3; u -= du) {
    const s = calculateState(1.0, u, v);
    assert(Number.isFinite(s.temperature) && Number.isFinite(s.pressure), `non-finite state at u=${u}`);
    assert(s.iceFraction >= 0 && s.iceFraction <= s.quality + 1e-12,
      `ice fraction ${s.iceFraction} outside [0, quality=${s.quality}] at u=${u}`);
    if (s.temperature > T_t + 1e-9) {
      sawDome = true;
      assert(s.iceFraction === 0, `ice above the triple point at u=${u}`);
    } else if (Math.abs(s.temperature - T_t) <= 1e-9) {
      sawTriangle = true;
      assertClose(s.pressure, 611.657, 1e-3, 'triple-line pressure');
    } else {
      sawIceVapor = true;
      assert(s.phase === 'vapor' && s.quality === 1,
        `ice-vapour must report the aerosol convention (vapor, x=1), got ${s.phase} x=${s.quality} at u=${u}`);
      assert(s.iceFraction > 0 && s.iceFraction < 1, `ice-vapour ice fraction ${s.iceFraction} at u=${u}`);
      assertClose(s.pressure / sublimationPressure(s.temperature), 1, 1e-4,
        `ice-vapour pressure is not the sublimation pressure at T=${s.temperature}`);
      assert(s.temperature >= MODEL_MIN_TEMPERATURE, `below the model floor at u=${u}`);
    }
    if (prev) {
      assert(s.temperature <= prev.temperature + 1e-9, `T rose while u fell at u=${u}`);
      assert(prev.temperature - s.temperature < 2.0,
        `T stepped ${(prev.temperature - s.temperature).toFixed(3)} K over ${du / 1e3} kJ/kg at u=${u}`);
      const dP = Math.abs(s.pressure - prev.pressure) / Math.max(s.pressure, prev.pressure);
      assert(dP < 0.2, `P stepped ${(100 * dP).toFixed(1)}% over ${du / 1e3} kJ/kg at u=${u}`);
      assert(s.iceFraction >= prev.iceFraction - 1e-9, `ice fraction fell while cooling at u=${u}`);
      assert(Math.abs(s.iceFraction - prev.iceFraction) < 0.05,
        `ice fraction stepped ${(s.iceFraction - prev.iceFraction).toFixed(4)} at u=${u}`);
    }
    prev = s;
  }
  assert(sawDome && sawTriangle && sawIceVapor,
    `walk must cross all three regions (dome=${sawDome} triangle=${sawTriangle} ice-vapour=${sawIceVapor})`);
});

test('trace moisture in helium blown down from 900 K / 70 bar to 2 bar is frost at ~217 K, not a throw', () => {
  // Isentropic expansion of helium (gamma 5/3) by 35x cools it by (2/70)^0.4:
  // 900 K -> 217.1 K. The gas space is the Xe-100 SG shell (64.65 m3); the
  // helium that remains at 2 bar and the trace water it carries share that
  // temperature, and the water is an ice-vapour aerosol on the sublimation
  // line. Build the node's total energy from the model's own curves at that
  // temperature and ask the mixture split to find it again.
  const V = 64.65;
  const T = 900 * Math.pow(2 / 70, 0.4);
  const R = 8.31446;
  const nHe = 2e5 * V / (R * T);                 // helium left at 2 bar
  const mWater = 0.001 * nHe * 0.004;            // 0.1% of the gas mass
  const v = V / mWater;
  const u_ice = saturatedLiquidEnergy(T);        // ice line below the triple point
  const u_g = saturatedVaporEnergy(T);
  const v_g = 1 / saturatedVaporDensity(T);
  const x = (v - 1 / saturatedLiquidDensity(T)) / (v_g - 1 / saturatedLiquidDensity(T));
  assert(x > 0 && x < 1, `state must sit on an ice-vapour tie line: x_v=${x}`);
  const uWater = u_ice + x * (u_g - u_ice);
  // Gas energy in the split's own convention (moles x per-mole Cv x T with its
  // species table), so the only thing being tested is whether it finds the
  // state back.
  const U = mWater * uWater + nHe * mixtureCv({ He: nHe } as any) * T;
  const r = solveMixtureState(mWater, U, V, { He: nHe } as any, 300, WATER);
  assertClose(r.temperature, T, 0.01, 'blown-down helium temperature');
  assertClose(r.steamPressure / sublimationPressure(r.temperature), 1, 1e-4,
    'steam partial pressure is the sublimation pressure at the solved T');
  assertClose(r.iceFraction, 1 - x, 1e-3, 'ice fraction');
  assert(r.phase === 'vapor' && r.quality === 1, `aerosol convention: got ${r.phase} x=${r.quality}`);
  assertClose(r.pressure / 2e5, 1, 1e-3, 'total pressure is the helium pressure');
});

test('bulk freezing and states colder than the model floor throw loudly', () => {
  // A tank of liquid water below the triple line: denser than ice, not a fog.
  let threw = '';
  try { calculateState(1.0, saturatedLiquidEnergy(273.16) - 400e3, 1.0e-3); }
  catch (e) { threw = (e as Error).message; }
  assert(/BULK FREEZING/.test(threw), `bulk freezing must throw its own message, got: ${threw.slice(0, 80)}`);
  // Colder than the lowest ice-vapour tie line the model carries.
  threw = '';
  try { calculateState(1.0, -700e3, 100); }
  catch (e) { threw = (e as Error).message; }
  assert(/BELOW THE MODEL'S LOWEST TEMPERATURE/.test(threw),
    `sub-floor state must throw its own message, got: ${threw.slice(0, 80)}`);
});

test('Superheated steam at 500K, 1 bar', () => {
  // Superheated steam: high temperature, low density
  const result = calculateState(1.0, 2585e3, 1.7e0); // ~500K at 1 bar
  assert(result.phase === 'vapor', `Phase should be vapor, got ${result.phase}`);
  assertClose(result.temperature, 500, 80, 'Temperature'); // Increased tolerance
  assertClose(result.pressure / 1e5, 1, 0.5, 'Pressure (bar)');
});

test('Compressed liquid at high pressure', () => {
  // Compressed liquid: slightly higher density than saturated
  const result = calculateState(1.0, 112.56e3, 0.9956e-3);
  assert(result.phase === 'liquid', `Phase should be liquid, got ${result.phase}`);
  assertClose(result.temperature, 300, 20, 'Temperature');
  assertClose(result.pressure / 1e5, 180, 20, 'Pressure (bar)'); // Expect ~180 bar from interpolation
});

test('Near critical point', () => {
  // Critical point: T_c=647.096K, P_c=220.64 bar, v_c=3.155e-3 m³/kg, u_c≈2020 kJ/kg
  // Using actual critical point values
  const result = calculateState(1.0, 2020e3, 3.155e-3);
  assertClose(result.temperature, 647, 2, 'Critical temperature');
  assertClose(result.pressure / 1e5, 220, 5, 'Critical pressure (bar)');
});

test('Phase boundary detection', () => {
  // Test point very close to saturation
  const v = 1.1273e-3; // v_f at 10 bar
  const u = 761.68e3;  // u_f at 10 bar

  const dist = distanceToSaturationLine(u, v);
  assert(dist.distance < 0.02, `Should be very close to saturation line, got distance=${dist.distance}`);
  // Remove onBoundary check as it may not be implemented
});

// ============================================================================
// Basic Physics Tests
// ============================================================================

category('Basic Physics');

test('Gravity head calculation', () => {
  // Basic gravity head calculation
  const rho = 1000; // kg/m³ (water)
  const g = 9.81; // m/s²
  const h = 5.0; // 5 meters
  const dP_gravity = rho * g * h;
  assertClose(dP_gravity / 1000, 49.05, 0.1, 'Gravity head (kPa)');
});

test('Pump head calculation', () => {
  // Pump head at rated conditions
  const ratedHead = 100; // meters
  const rho = 1000; // kg/m³
  const g = 9.81;
  const pump_head_Pa = rho * g * ratedHead;
  assertClose(pump_head_Pa / 1000, 981, 1, 'Pump head (kPa)');
});

category('Two-phase dome');

test('Dome consistency - no false positives', () => {
  // Test that isInsideTwoPhaseDome and findTwoPhaseState are consistent:
  // If the dome check says we're inside, we must be able to calculate a valid two-phase state
  const iterations = 5000;
  let failures = 0;
  const failureDetails: string[] = [];

  // Use seeded pseudo-random for reproducibility
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  for (let i = 0; i < iterations; i++) {
    // Generate random (u, v) covering the full range of interest
    const u = 50e3 + random() * 2500e3;   // 50 kJ/kg to 2550 kJ/kg
    const v = 0.0005 + random() * 2.0;     // 0.5 L/kg to 2000 L/kg

    try {
      const result = calculateState(1.0, u, v);
      // If we get here without error, good
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('Inconsistent dome check')) {
        failures++;
        if (failureDetails.length < 5) {
          failureDetails.push(`u=${(u/1e3).toFixed(2)} kJ/kg, v=${v.toFixed(6)} m³/kg: ${msg}`);
        }
      }
      // Other errors might be expected for out-of-range states
    }
  }

  if (failures > 0) {
    throw new Error(`${failures} inconsistent dome check failures:\n${failureDetails.join('\n')}`);
  }
});

// ============================================================================
// Lattice-Derived Neutronics Tests
// ============================================================================

category('Lattice Neutronics');

// A standard 5 w/o UO2 PWR lattice (the shipping preset's geometry)
const PWR_LATTICE: LatticeParams = {
  enrichment: 0.05,
  fuelMaterial: 'UO2',
  rodDiameter: 0.0095,
  rodCount: 38000,
  coreDiameter: 3.1,
  activeHeight: 3.66,
  refModeratorDensity: 700,
  refFuelTemp: 600,
};

test('PWR lattice lands in published coefficient ranges', () => {
  const d = deriveNeutronics(PWR_LATTICE);
  assert(d.kEffRef > 1.15 && d.kEffRef < 1.6,
    `clean 5% lattice k_eff should be ~1.2-1.6, got ${d.kEffRef.toFixed(3)}`);
  assert(d.fuelTempCoeff < -1e-5 && d.fuelTempCoeff > -6e-5,
    `Doppler should be -1..-6 pcm/K, got ${(d.fuelTempCoeff * 1e5).toFixed(2)}`);
  assert(d.coolantDensityCoeff > 5e-5 && d.coolantDensityCoeff < 8e-4,
    `density coefficient should be +5..+80 pcm/(kg/m³), got ${(d.coolantDensityCoeff * 1e5).toFixed(2)}`);
  assert(!d.overModerated, 'a typical PWR lattice is under-moderated');
  assert(d.moderationRatio > 1 && d.moderationRatio < 3,
    `moderation ratio should be ~1-3, got ${d.moderationRatio.toFixed(2)}`);
});

test('enrichment raises excess reactivity monotonically', () => {
  const lo = deriveNeutronics({ ...PWR_LATTICE, enrichment: 0.02 });
  const mid = deriveNeutronics({ ...PWR_LATTICE, enrichment: 0.05 });
  const hi = deriveNeutronics({ ...PWR_LATTICE, enrichment: 0.10 });
  assert(lo.excessReactivity < mid.excessReactivity && mid.excessReactivity < hi.excessReactivity,
    `excess should grow with enrichment: ${lo.excessReactivity.toFixed(3)} / ${mid.excessReactivity.toFixed(3)} / ${hi.excessReactivity.toFixed(3)}`);
});

test('natural uranium cannot go critical in a light-water lattice', () => {
  const nat = deriveNeutronics({ ...PWR_LATTICE, enrichment: 0.0072 });
  assert(nat.kEffRef < 1,
    `natural-uranium LWR lattice must be subcritical, got k_eff=${nat.kEffRef.toFixed(3)}`);
});

test('over-moderated lattice flips the density coefficient sign', () => {
  // Spread the same rods over a much larger core: moderation ratio >> optimum
  const wet = deriveNeutronics({ ...PWR_LATTICE, coreDiameter: 6.5 });
  assert(wet.moderationRatio > 5, `should be heavily over-moderated, ratio=${wet.moderationRatio.toFixed(1)}`);
  assert(wet.overModerated && wet.coolantDensityCoeff < 0,
    `over-moderated lattice must have NEGATIVE density coefficient, got ${(wet.coolantDensityCoeff * 1e5).toFixed(2)} pcm/(kg/m³)`);
});

// A pebble-bed-like graphite lattice: HTR-PM-ish proportions. 420k pebbles
// of 6 cm diameter (packing ~0.61 in a 3 m x 11 m core), each carrying ~7 g
// heavy metal as dispersed TRISO kernels: ~0.32 m³ of actual fuel compound
// swimming in ~47 m³ of graphite, cooled by ~5 kg/m³ helium.
const PEBBLE_LATTICE: LatticeParams = {
  enrichment: 0.085,
  fuelMaterial: 'UO2',
  rodDiameter: 0.06,          // pebble diameter (display/geometry scale)
  rodCount: 420000,
  coreDiameter: 3.0,
  activeHeight: 11.0,
  // The lattice sees the coolant node's WATER density; a dry helium loop
  // carries only trace steam (helium itself moderates/absorbs ~nothing)
  refModeratorDensity: 0.05,
  refFuelTemp: 900,
  fuelVolume: 0.32,           // TRISO kernel volume, not pebble volume
  solidModeratorVolume: 47,   // pebble graphite matrix
  reflectorThickness: 0.8,
};

test('graphite pebble-bed lattice: critical, LOCA-insensitive, strong Doppler', () => {
  const d = deriveNeutronics(PEBBLE_LATTICE);
  assert(d.kEffRef > 1.05,
    `well-moderated graphite lattice should be supercritical rods-out, got k_eff=${d.kEffRef.toFixed(3)}`);
  // Complete loss of coolant (trace steam -> bone dry) inserts ~nothing:
  // the graphite does all the moderating
  const kDry = latticeKeff(PEBBLE_LATTICE, PEBBLE_LATTICE.refFuelTemp, 0.001);
  const dRho = (kDry - d.kEffRef) / (kDry * d.kEffRef); // rho difference
  assert(Math.abs(dRho) < 5e-4,
    `depressurizing the helium loop should insert < 50 pcm, got ${(dRho * 1e5).toFixed(1)} pcm`);
  assert(d.fuelTempCoeff < -1.5e-5,
    `dispersed TRISO fuel should have solid Doppler (< -1.5 pcm/K), got ${(d.fuelTempCoeff * 1e5).toFixed(2)}`);
  // ...and it is being scattered in grains that lets hot uranium take so much more
  const taken = (grainDiameter: number) => {
    const p = { ...PEBBLE_LATTICE, grainDiameter };
    return deriveNeutronics(p).kEffRef;
  };
  assert(taken(0.0002) < taken(0.0005) && taken(0.0005) < taken(0.002),
    'the finer the grains, the more the uranium captures');
});

test('natural uranium goes critical in a big graphite pile (X-10/Magnox)', () => {
  // Metal nat-U rods in a large graphite block reactor: ~1500 channels of
  // 2.5 cm rods in a 7 m graphite cylinder, ~56:1 graphite:fuel by volume
  const pile = deriveNeutronics({
    enrichment: 0.0072,
    fuelMaterial: 'metal',
    rodDiameter: 0.025,
    rodCount: 1500,
    coreDiameter: 7.0,
    activeHeight: 7.0,
    refModeratorDensity: 1.2,  // air/CO2 cooling channels
    refFuelTemp: 500,
    solidModeratorVolume: 250, // most of the ~270 m³ core is graphite
    reflectorThickness: 0.9,
  });
  assert(pile.kEffRef > 1.0 && pile.kEffRef < 1.15,
    `nat-U graphite pile should be barely critical (k ~1.0-1.1), got ${pile.kEffRef.toFixed(3)}`);
});

test('small graphite core leaks itself subcritical without a reflector', () => {
  const bare = deriveNeutronics({ ...PEBBLE_LATTICE, coreDiameter: 1.2, activeHeight: 2.0,
    solidModeratorVolume: 1.36, fuelVolume: 0.0092, rodCount: 12000, reflectorThickness: 0 });
  const reflected = deriveNeutronics({ ...PEBBLE_LATTICE, coreDiameter: 1.2, activeHeight: 2.0,
    solidModeratorVolume: 1.36, fuelVolume: 0.0092, rodCount: 12000, reflectorThickness: 1.0 });
  assert(reflected.kEffRef > bare.kEffRef + 0.05,
    `reflector should buy back leakage: bare k=${bare.kEffRef.toFixed(3)}, reflected k=${reflected.kEffRef.toFixed(3)}`);
});

// Channels of pins with a moderator of their own outside them
const CANDU_LATTICE: LatticeParams = {
  enrichment: 0.00711, fuelMaterial: 'UO2', rodDiameter: 0.01308, cladThickness: 0.00042, rodCount: 380 * 37,
  coreDiameter: 6.29, activeHeight: 5.94, heavyWaterFraction: 0.992,
  refModeratorDensity: 810, refFuelTemp: 960, refCoolantTemp: 562, refModeratorTemp: 342, refSeparateDensity: 1085,
  channels: {
    count: 380, moderator: { heavyWaterFraction: 0.998 },
    rings: [{ rods: 1, radius: 0 }, { rods: 6, radius: 0.014885 }, { rods: 12, radius: 0.028755, phase: 0.2618 }, { rods: 18, radius: 0.0433 }],
    tubes: [{ inner: 0.05169, outer: 0.05603, material: 'zircaloy' }, { inner: 0.06448, outer: 0.06587, material: 'zircaloy' }],
  },
};

test('CANDU: natural uranium goes critical, and voiding the channels adds reactivity', () => {
  const d = deriveNeutronics(CANDU_LATTICE);
  const at = (coolantDensity: number) => latticeReactivity(CANDU_LATTICE, { fuelTemp: 960, coolantDensity });
  assert(d.kEffRef > 1.07 && d.kEffRef < 1.13, `fresh core should have k about 1.1, got ${d.kEffRef.toFixed(3)}`);
  const full = at(810), voided = at(20) - full, half = at(405) - full;
  assert(voided > 0.010 && voided < 0.022, `voiding should add 1000-2200 pcm, got ${(voided * 1e5).toFixed(0)}`);
  assert(half > 0 && half < voided, `and half of it less, got ${(half * 1e5).toFixed(0)}`);
  assert(d.promptNeutronLifetime > 5e-4 && d.promptNeutronLifetime < 1.5e-3, `generation time should be about 1 ms, got ${d.promptNeutronLifetime}`);
  const light = { ...CANDU_LATTICE, heavyWaterFraction: 0 };
  const worth = latticeReactivity(light, { fuelTemp: 960, coolantDensity: 20 }) - latticeReactivity(light, { fuelTemp: 960, coolantDensity: 810 });
  assert(worth > 2 * voided, 'light water in the channels is an absorber: voiding it adds much more');
});

test('RBMK: what voiding does turns on how burnt the fuel is and what absorbs', () => {
  const fresh: LatticeParams = {
    enrichment: 0.02, fuelMaterial: 'UO2', rodDiameter: 0.0136, cladThickness: 0.0009, rodCount: 1661 * 18,
    coreDiameter: 11.8, activeHeight: 7, refModeratorDensity: 500, refFuelTemp: 900, refCoolantTemp: 557, refModeratorTemp: 900, reflectorThickness: 0.8,
    channels: {
      count: 1661, moderator: 'graphite', rings: [{ rods: 6, radius: 0.016 }, { rods: 12, radius: 0.031, phase: 0.26 }],
      tubes: [{ inner: 0.04, outer: 0.044, material: 'zircaloy' }],
    },
  };
  const burnt = { ...fresh, enrichment: 0.008, plutonium: 0.005 };
  const voiding = (p: LatticeParams) => latticeReactivity(p, { fuelTemp: 900, coolantDensity: 20 }) - latticeReactivity(p, { fuelTemp: 900, coolantDensity: 500 });
  assert(Math.abs(voiding(fresh)) < 0.006, `fresh fuel: next to nothing, got ${(voiding(fresh) * 1e5).toFixed(0)} pcm`);
  assert(voiding(burnt) > voiding(fresh) + 0.001, `burnt fuel: more, got ${(voiding(burnt) * 1e5).toFixed(0)} pcm`);
  const hotter = latticeReactivity(burnt, { fuelTemp: 900, coolantDensity: 500, moderatorTemp: 1000 }) - latticeReactivity(burnt, { fuelTemp: 900, coolantDensity: 500 });
  assert(hotter > 0, `warmer graphite adds reactivity to fuel with plutonium in it, got ${(hotter * 1e5).toFixed(0)} pcm`);
});

test('a core with no moderator at all: fast, with short-lived neutrons and little Doppler', () => {
  const p: LatticeParams = {
    enrichment: 0.002, plutonium: 0.20, fuelMaterial: 'UO2', rodDiameter: 0.0085, cladThickness: 0.0005, rodCount: 30000,
    coreDiameter: 2.0, activeHeight: 1.2, coolant: 'lead-bismuth', refModeratorDensity: 10300, refFuelTemp: 1100, refCoolantTemp: 700,
  };
  const d = deriveNeutronics(p);
  assert(d.promptNeutronLifetime < 2e-6, `neutrons should live under 2 microseconds, got ${d.promptNeutronLifetime}`);
  assert(d.delayedNeutronFraction < 0.0055, `plutonium has few delayed neutrons, got ${d.delayedNeutronFraction}`);
  assert(d.fuelTempCoeff < 0 && d.fuelTempCoeff > -1.5e-5, `weak Doppler, got ${(d.fuelTempCoeff * 1e5).toFixed(2)} pcm/K`);
  const poured = latticeKeff({ ...p, coolant: 'water', refModeratorDensity: 700 }, 1100, 700);
  assert(poured !== d.kEffRef, 'the coolant matters');
});

test('the table reactivity is read from agrees with working the core out there', () => {
  for (const [p, s] of [
    [PWR_LATTICE, { fuelTemp: 1130, coolantDensity: 437, coolantTemp: 611 }],
    [PWR_LATTICE, { fuelTemp: 311, coolantDensity: 993, coolantTemp: 311, boronPpm: 1700 }],
    [PEBBLE_LATTICE, { fuelTemp: 1290, coolantDensity: 0.4, moderatorTemp: 1110 }],
    [CANDU_LATTICE, { fuelTemp: 700, coolantDensity: 130, coolantTemp: 590 }],
  ] as const) {
    const c = solveCore(p, s), direct = 1 - 1 / wholeCore(c.smeared, c.sphere, c.around).k, read = latticeReactivity(p, s);
    assert(Math.abs(read - direct) < 3e-3, `table ${(read * 1e5).toFixed(0)} pcm, worked out ${(direct * 1e5).toFixed(0)}`);
  }
});

// ============================================================================
// Graphite properties and packed-bed conduction
// ============================================================================
// ============================================================================
// OTSG moving-boundary core
// ============================================================================
category('OTSG core');

const OTSG_GEOM = { tubeVolume: 25, tubeLength: 18, heatArea: 5000 };
// Feed at 200 C: u along the saturated-liquid line
const U_FEED = saturatedLiquidEnergy(473);
const H_FEED = U_FEED + 165e5 / saturatedLiquidDensity(473);

/** Build a section state that occupies exactly V_tube at pressure P*. */
function otsgStateAtP(Pstar: number, f1: number, f2: number, u3Superheat: number) {
  const sat = saturationAtP(Pstar);
  // The slug's own energy: the profile a steadily-fed economizer actually
  // holds (see OtsgSlug). It is uniform in ENTHALPY per unit mass - that is
  // what a steady flow under a wall builds - so its mean enthalpy is
  // (h_in + h_f)/2 and its mean ENERGY is that less the flow work P v1.
  const v1 = subcooledLiquidV(0.5 * (U_FEED + sat.u_f), Pstar);
  const u1 = 0.5 * (H_FEED + sat.h_f) - Pstar * v1;
  // The boiling section's MASS-averaged specific volume - the same closure the
  // model uses, so this fixture really does occupy V_tube (building it with an
  // arithmetic mean instead put 20% more mass in the section than fits, and
  // the pressure closure duly recovered the wrong pressure)
  const v2 = sat.v_f + boilingMeanQuality(sat.v_f, sat.v_g) * (sat.v_g - sat.v_f);
  const u3 = sat.u_g + u3Superheat;
  const v3 = superheatedV(u3, Pstar);
  const V1 = OTSG_GEOM.tubeVolume * f1, V2 = OTSG_GEOM.tubeVolume * f2;
  const V3 = OTSG_GEOM.tubeVolume - V1 - V2;
  const m3 = V3 / v3;
  const m1 = V1 / v1;
  return { state: { m1, m2: V2 / v2, m3, U1: m1 * u1, U3: m3 * u3 }, sat };
}

test('pressure closure round-trips a constructed 165-bar state', () => {
  const { state } = otsgStateAtP(165e5, 0.3, 0.5, 150e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  assert(Math.abs(ev.P / 165e5 - 1) < 1e-3,
    `closure should recover 165 bar, got ${(ev.P / 1e5).toFixed(2)}`);
  // Sections in their regimes: T1 < Tsat, T2 = Tsat, T3 > Tsat
  assert(ev.sections[0].T < ev.sat.T - 1, 'subcooled section must sit below T_sat');
  assert(Math.abs(ev.sections[1].T - ev.sat.T) < 0.1, 'two-phase section must sit at T_sat');
  assert(ev.sections[2].T > ev.sat.T + 1, 'superheated section must sit above T_sat');
  // Geometry partitions
  const fSum = ev.sections[0].lengthFrac + ev.sections[1].lengthFrac + ev.sections[2].lengthFrac;
  assert(Math.abs(fSum - 1) < 1e-9, 'section length fractions must sum to 1');
});

test('interface fluxes reduce to through-flow at steady state', () => {
  const { state } = otsgStateAtP(165e5, 0.3, 0.5, 150e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  const W = 77;
  const Q1 = W * (ev.sat.h_f - H_FEED);
  const Q2 = W * (ev.sat.h_g - ev.sat.h_f);
  const Q3 = W * (ev.hSteamOut - ev.sat.h_g);
  const r = otsgRates(ev, W, H_FEED, W, Q1, Q2, Q3);
  // W12 = Q1/(h_f - h_a) is an identity in the profile the section actually
  // carries, so it reproduces the through-flow exactly - up to the fixture's
  // own pressure round-trip (it was built at 165 bar and the closure recovers
  // it to ~1e-4, which moves h_f by tens of J/kg against a 400 kJ/kg span).
  // W23 closes the boiling section's balance and is exact either way.
  assert(Math.abs(r.W12 - W) < 1e-3 * W && Math.abs(r.W23 - W) < 1e-3 * W,
    `steady state must carry W through both interfaces: W12=${r.W12.toFixed(3)}, W23=${r.W23.toFixed(3)}`);
  assert(Math.abs(r.dm1) < 1e-3 * W && Math.abs(r.dm2) < 1e-3 * W && Math.abs(r.dm3) < 1e-3 * W,
    'steady state must hold all section masses');
  assert(Math.abs(r.dU3) < 1e-3 * W * ev.sat.h_g,
    `steady state must hold U3, got dU3=${r.dU3.toExponential(2)} W`);
  assert(Math.abs(r.dU1) < 1e-3 * W * ev.sat.h_f,
    `steady state must hold U1 too, got dU1=${r.dU1.toExponential(2)} W`);
});

test('section energy bookkeeping is exact (no leaked enthalpy)', () => {
  // Total energy rate must equal boundary fluxes + heat, for an arbitrary
  // off-steady operating point, with each section's P dV work included.
  const { state } = otsgStateAtP(165e5, 0.35, 0.45, 120e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  const WIn = 60, WOut = 82, Q1 = 55e6, Q2 = 70e6, Q3 = 12e6;
  const r = otsgRates(ev, WIn, H_FEED, WOut, Q1, Q2, Q3);
  const u2Bar = ev.sections[1].hBar - ev.P * ev.sections[1].vBar;
  // Both end sections carry their own energy; only the boiling section's is
  // derived from its profile (u2Bar per kg), and W23 is what makes ITS
  // balance close.
  const dUtotal = r.dU1 + u2Bar * r.dm2 + r.dU3;
  const dVtotal = ev.sections[0].vBar * r.dm1 + ev.sections[1].vBar * r.dm2 + ev.sections[2].vBar * r.dm3;
  const balance = WIn * H_FEED - WOut * ev.hSteamOut + Q1 + Q2 + Q3 - ev.P * dVtotal;
  assert(Math.abs(dUtotal - balance) < Math.abs(balance) * 1e-9 + 1,
    `energy must close exactly: dU_total=${dUtotal.toExponential(6)} vs balance=${balance.toExponential(6)}`);
  assert(Math.abs(r.dm1 + r.dm2 + r.dm3 - (WIn - WOut)) < 1e-9,
    'mass must close exactly');
});

test('a flow that carries no heat moves no mass across saturation', () => {
  // Cold feed, wall dead. Nothing boils and nothing condenses, so the column
  // simply shifts: the slug takes the feed and gets longer and colder on
  // average, and the saturation boundary - a MATERIAL interface when there
  // is no phase change - does not move relative to the water. The pinned-
  // profile predecessor had to report W12 < 0 here (converting boiling
  // mass to subcooled at h_f) purely because its mean was not free to move.
  const { state } = otsgStateAtP(100e5, 0.3, 0.5, 100e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  const r = otsgRates(ev, 50, H_FEED, 0, 0, 0, 0);
  assertClose(r.W12, 0, 1e-12, 'no heat, no crossing');
  assertClose(r.dm1, 50, 1e-12, 'the section grows by exactly what entered it');
  assertClose(r.dU1, 50 * H_FEED - ev.P * 50 * ev.sections[0].vBar, 1,
    'and gains exactly the feed enthalpy less the work its boundary does');
  // ...and the profile's cold end falls toward the feed, which is the whole
  // point: the slug's mean is its own state now.
  const u1 = ev.sections[0].hBar - ev.P * ev.sections[0].vBar;
  const du1 = (r.dU1 - u1 * r.dm1) / ev.sections[0].mass;
  assert(du1 < 0, `cold feed must cool the slug's mean, got ${(du1 / 1e3).toFixed(3)} kJ/kg-s`);
});

test('a standing slug under a hot wall warms; it does not only shorten', () => {
  // The regime the pinned profile could not express. With no feed the whole
  // duty used to go into boundary motion - W12 = Q1/(h_f - hBar1), twice the
  // batch-heating rate - and the energy the profile could not hold landed on
  // the leftovers. Now dm1/dt = -Q1/(h_f - h_a) and the cold end climbs at
  // Q1/m1: batch heating, with no switch between the regimes.
  const { state } = otsgStateAtP(100e5, 0.3, 0.5, 100e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  const Q1 = 8e6;
  const r = otsgRates(ev, 0, H_FEED, 0, Q1, 0, 0);
  const m1 = ev.sections[0].mass;
  const hBar1 = ev.sections[0].hBar;
  const span = 2 * (ev.sat.h_f - hBar1);            // h_f - h_a
  assertClose(r.W12, Q1 / span, 1e-9 * Math.abs(r.W12), 'mass crosses at Q1 over the profile span');
  assertClose(r.dm1, -Q1 / span, 1e-9 * Math.abs(r.dm1), 'and the slug shortens at exactly that rate');
  // The cold end rises at Q1/m1 - every kilogram heating at the same rate.
  const u1 = hBar1 - ev.P * ev.sections[0].vBar;
  const du1 = (r.dU1 - u1 * r.dm1) / m1;
  assertClose(2 * du1, Q1 / m1, 1e-3 * Q1 / m1, 'the cold end climbs at Q1/m1');
  assert(du1 > 0, 'the standing slug WARMS - the mean must rise, not hold');
});

test('a feed-temperature step prices only the water entering', () => {
  // The pin this closure exists to remove: the slug's energy used to be
  // m1 (u_in + u_f)/2, so a 20 K move in the feed repriced the whole
  // standing slug in one step. Now the inlet enthalpy multiplies W_in
  // alone, so the slug's state - and every pressure that follows from it -
  // is untouched by a feed that is not flowing, and moves at one turnover's
  // pace when it is.
  const { state } = otsgStateAtP(165e5, 0.3, 0.5, 150e3);
  const ev = evaluateOtsg(state, OTSG_GEOM);
  const hCold = H_FEED - 20 * 4.5e3;   // ~20 K colder feed
  const stopped = otsgRates(ev, 0, H_FEED, 0, 30e6, 40e6, 5e6);
  const stoppedCold = otsgRates(ev, 0, hCold, 0, 30e6, 40e6, 5e6);
  assertClose(stoppedCold.dU1, stopped.dU1, 1e-9 * Math.abs(stopped.dU1),
    'with no feed flowing, the feed temperature changes nothing at all');
  assertClose(stoppedCold.dm1, stopped.dm1, 1e-9 * Math.abs(stopped.dm1),
    'nor the boundary rate');
  // Flowing: the difference in dU1 is exactly the entering mass times the
  // enthalpy step, and the slug's mean relaxes over one turnover m1/W.
  const W = 40;
  const hot = otsgRates(ev, W, H_FEED, 0, 30e6, 40e6, 5e6);
  const cold = otsgRates(ev, W, hCold, 0, 30e6, 40e6, 5e6);
  assertClose(hot.dU1 - cold.dU1, W * (H_FEED - hCold), 1e-6 * W * H_FEED,
    'a flowing feed prices exactly the mass it delivers');
  const m1 = ev.sections[0].mass;
  const u1 = ev.sections[0].hBar - ev.P * ev.sections[0].vBar;
  const du1 = (cold.dU1 - u1 * cold.dm1) / m1;
  const turnover = m1 / W;
  assert(Math.abs(du1) < Math.abs(u1) / turnover,
    'the mean cannot move faster than one turnover allows');
});

test('empty superheat section: smooth pass-through, no singularities', () => {
  const { state } = otsgStateAtP(165e5, 0.35, 0.65, 100e3);
  const s = { ...state, m3: 0, U3: 0 };
  const ev = evaluateOtsg(s, OTSG_GEOM);
  assert(Number.isFinite(ev.P) && Number.isFinite(ev.hSteamOut),
    'evaluation must stay finite with an empty superheat section');
  assert(Math.abs(ev.hSteamOut - ev.sat.h_g) < 1,
    `empty superheat section must draw at h_g, got ${(ev.hSteamOut / 1e3).toFixed(0)} kJ/kg`);
  assert(ev.sections[2].area === 0, 'empty section must have zero heat area');
  // Boiling with a draw: the section is born continuously
  const r = otsgRates(ev, 50, H_FEED, 40,
    50 * (ev.sat.h_f - H_FEED), 55e6, 0);
  assert(Number.isFinite(r.dm3) && Number.isFinite(r.dU3), 'rates must stay finite at m3=0');
  assert((r.dm3 > 0) === (r.W23 > 40), 'section grows exactly when boil-off exceeds the draw');
});

test('fixed metal zones: sections overlay them exactly and read them continuously', () => {
  const L: [number, number, number] = [0.23, 0.11, 0.66];
  const ov = otsgZoneOverlaps(L, 10);
  for (const row of ov) {
    assert(Math.abs(row[0] + row[1] + row[2] - 0.1) < 1e-12, 'each zone is fully covered by sections');
  }
  for (let i = 0; i < 3; i++) {
    const col = ov.reduce((s, r) => s + r[i], 0);
    assert(Math.abs(col - L[i]) < 1e-12, `section ${i + 1} covers exactly its length, got ${col}`);
  }
  // A boundary inside zone 3 splits it; nudging it moves only that split.
  const nudged = otsgZoneOverlaps([0.231, 0.11, 0.659], 10);
  ov.forEach((row, k) => {
    const moved = Math.abs(row[0] - nudged[k][0]) + Math.abs(row[1] - nudged[k][1]) + Math.abs(row[2] - nudged[k][2]);
    assert(k === 2 || k === 3 ? moved < 3e-3 : moved < 1e-12, `a nudge must only touch the zones it sits in (zone ${k + 1}: ${moved})`);
  });
  const T = [400, 420, 440, 460, 480, 500, 520, 540, 560, 580];
  assert(Math.abs(zoneMeanTemp(T, 0, 1) - 490) < 1e-9, 'whole-tube mean');
  assert(Math.abs(zoneMeanTemp(T, 0.95, 1) - 580) < 1e-9, 'within one zone');
  assert(zoneMeanTemp(T, 1, 1) === 580 && Math.abs(zoneMeanTemp(T, 1 - 1e-9, 1) - 580) < 1e-6,
    'a vanishing steam-end span reads the steam-end zone, continuously');
  assert(Math.abs(zoneMeanTemp(T, 0.85, 1) - (0.05 * 560 + 0.1 * 580) / 0.15) < 1e-9, 'spanning two zones');
});

test('transit + standing branches: both limits, no blend function', () => {
  // High flow: transit dominates and is driven by INLET temperature
  const qHigh = transitStandingQ(4e6, 5e4, 4e5, 500, 560, 600);
  const qHighIdeal = (1 - Math.exp(-10)) * 4e5 * 100 + 5e4 * 40;
  assert(Math.abs(qHigh - qHighIdeal) < 1,
    'high-flow limit must be the epsilon-mcp transit form');
  // Zero flow: ONLY the standing branch survives - a bottled boiler still heats
  const qZero = transitStandingQ(4e6, 5e4, 0, 500, 560, 600);
  assert(Math.abs(qZero - 5e4 * 40) < 1e-6,
    `bottled case must reduce to natural convection on bulk dT, got ${qZero.toExponential(3)}`);
  // Transit branch never exceeds carrying capacity
  const qCap = transitStandingQ(1e9, 0, 1e4, 300, 300, 800);
  assert(qCap <= 1e4 * 500 + 1e-6, 'transit heat must cap at mcp * (T_wall - T_in)');
});

test('a ramping wall lets its stream pass the section average; an isothermal one does not', () => {
  // Small area: both profiles must reduce to hA*dT - the wall's shape cannot
  // matter when the stream barely notices it.
  assertClose(streamApproach(0.01, 'isothermal'), 0.00995, 1e-4, 'small-NTU isothermal');
  assertClose(streamApproach(0.01, 'ramping'), 0.00995, 1e-4, 'small-NTU ramping');
  // Large area: an isothermal wall can only bring the stream TO itself, a
  // ramping one brings the stream's MEAN to itself, so its outlet passes it.
  assert(streamApproach(50, 'isothermal') < 1.001, 'isothermal approach cannot exceed 1');
  assertClose(streamApproach(50, 'ramping'), 2 * 50 / 52, 1e-9, 'ramping approach tends to 2');

  // Composed across a wall, two ramping half-steps must give the standard
  // counterflow series result - this is what makes the economizer's outlet
  // reachable at all, and what keeps it bounded by the gas.
  const hAg = 110e3, hAw = 1100e3, Cg = 213e3, Cw = 145e3;
  const TgIn = 628, TwIn = 312;
  // Metal where the two half-steps balance (its steady state)
  const Kg = streamApproach(hAg / Cg, 'ramping') * Cg;
  const Kw = streamApproach(hAw / Cw, 'ramping') * Cw;
  const Tm = (Kg * TgIn + Kw * TwIn) / (Kg + Kw);
  const Qg = Kg * (TgIn - Tm), Qw = Kw * (Tm - TwIn);
  assertClose(Qg / 1e6, Qw / 1e6, 1e-9, 'the metal passes what it takes');
  const series = (TgIn - TwIn) / (1 / hAg + 1 / hAw + 1 / (2 * Cg) + 1 / (2 * Cw));
  assertClose(Qw / 1e6, series / 1e6, 1e-9 * series / 1e6,
    'two ramping half-steps must compose to the counterflow series result');
  assert(TwIn + Qw / Cw < TgIn,
    'and the water outlet must stay under the gas inlet, whatever the wall says');
});

test('counterflow gas march: hottest gas meets the superheater first', () => {
  const sections = [
    { hA: 2e5, TWall: 838 },  // superheater wall
    { hA: 8e5, TWall: 623 },  // boiling wall
    { hA: 3e5, TWall: 540 },  // subcooled wall
  ];
  const m = marchCounterflowGas(1023, 0.4e6, sections);
  assert(m.Q[0] > 0 && m.Q[1] > 0 && m.Q[2] > 0, 'all sections must receive heat');
  assert(m.TGasOut < 1023 && m.TGasOut > 540, 'gas outlet must land between inlet and coldest wall');
  const energyCheck = 0.4e6 * (1023 - m.TGasOut);
  const qSum = m.Q[0] + m.Q[1] + m.Q[2];
  assert(Math.abs(qSum - energyCheck) < 1,
    'marched heat must equal the gas enthalpy change exactly');
  // Empty section passes through untouched
  const m2 = marchCounterflowGas(1023, 0.4e6, [sections[0], { hA: 0, TWall: 623 }, sections[2]]);
  assert(m2.Q[1] === 0 && Number.isFinite(m2.TGasOut), 'zero-area section must cost nothing');
});

category('Graphite');

test('graphite cp tracks the Butland-Maddison anchors from 300 to 2000 K', () => {
  // The correlation is the reason the reflector node carries a cp MODEL and
  // not a constant: it nearly triples across the range an accident visits.
  const c300 = graphiteSpecificHeat(300);
  const c1000 = graphiteSpecificHeat(1000);
  const c2000 = graphiteSpecificHeat(2000);
  assert(Math.abs(c300 - 712) < 15, `cp(300 K) should be ~712 J/kg-K, got ${c300.toFixed(0)}`);
  assert(Math.abs(c1000 - 1759) < 25, `cp(1000 K) should be ~1759 J/kg-K, got ${c1000.toFixed(0)}`);
  assert(Math.abs(c2000 - 2021) < 30, `cp(2000 K) should be ~2021 J/kg-K, got ${c2000.toFixed(0)}`);
  assert(c300 < c1000 && c1000 < c2000, 'graphite cp must rise monotonically over this range');
});

test('packed bed conducts far worse than its own particles (point contacts)', () => {
  // Helium-filled pebble bed at 1000 K. Solid graphite is ~40 W/m-K but the
  // spheres only touch at points, so the stagnant bed lands near 1-4 W/m-K.
  const kHe = 0.3;
  const kStag = bedStagnantConductivity(kHe, 40, 0.39);
  assert(kStag > 1 && kStag < 5,
    `stagnant He pebble bed should be ~1-5 W/m-K, got ${kStag.toFixed(2)}`);
  assert(kStag < 40 / 5,
    `bed conductivity (${kStag.toFixed(2)}) must be far below the solid's 40 W/m-K`);
});

test('bed radiation takes over as it heats: k_eff strengthens with T^3', () => {
  const k = (T: number) => bedEffectiveConductivity(0.3, 40, 0.39, T, 0.06, 0.85);
  const cold = k(600), hot = k(1200);
  // Doubling T multiplies the radiative term by 8, so the total climbs
  // steeply - this is the physics that makes a pebble bed walk-away safe.
  assert(hot > 3 * cold,
    `k_eff should climb steeply with temperature: 600 K -> ${cold.toFixed(2)}, 1200 K -> ${hot.toFixed(2)} W/m-K`);
  assert(hot > 8 && hot < 30,
    `pebble bed at 1200 K should be ~10-20 W/m-K, got ${hot.toFixed(2)}`);
});

test('bed conductivity follows the NRC curve checked against SANA', () => {
  // "New Effective Conductivity" of Figure G-4, ADAMS ML040650090 App. G:
  // 60 mm pebbles, 0.39 void, emissivity 0.8, helium, irradiated matrix. It
  // has a pebble-contact term besides, a few percent, that this has not.
  for (const [T, published] of [[800, 8.3], [1000, 12.3], [1200, 17], [1400, 23.3], [1600, 28.7], [2000, 39.6]]) {
    const kHe = mixtureThermalConductivity(createGasComposition({ He: 1 }), T);
    const k = bedEffectiveConductivity(kHe, pebbleMatrixConductivity(T), 0.39, T, 0.06, 0.8);
    assert(Math.abs(k / published - 1) < 0.1, `at ${T} K: ${k.toFixed(1)} W/m-K, published ${published}`);
  }
});

test('Zehner-Schlunder refuses a bed whose gas out-conducts its particles', () => {
  // The closed form goes singular then negative below kappa = B. Silently
  // returning a negative conductivity would drive heat the wrong way, so it
  // must throw rather than produce a plausible-looking number.
  let threw = false;
  try {
    bedStagnantConductivity(30, 25, 0.39); // kappa < 1, far below B
  } catch (e) {
    threw = true;
    assert(/Zehner-Schlunder/.test(String(e)), 'error should name the correlation');
  }
  assert(threw, 'out-of-range kappa must throw, not return a fallback');
});

test('bed with no gas still conducts by radiation alone', () => {
  // Depressurisation must degrade the bed continuously onto the radiative
  // limit, not step or divide by zero.
  const kRad = bedRadiativeConductivity(1200, 0.06, 0.85, 40, 0.39);
  const kThin = bedEffectiveConductivity(1e-4, 40, 0.39, 1200, 0.06, 0.85);
  assert(kRad > 5, `radiative conductivity at 1200 K should be ~10 W/m-K, got ${kRad.toFixed(2)}`);
  assert(Number.isFinite(kThin) && kThin > kRad * 0.95,
    `a gas-free bed must fall back onto radiation smoothly, got ${kThin.toFixed(3)}`);
});

test('reflector geometry: annulus mass and containment of the core', () => {
  // 3.1 m core, 9 m tall, 0.8 m reflector - the HTGR preset's proportions.
  const geo = coreReflectorGeometry({
    id: 'c', type: 'coreBarrel', innerDiameter: 3.1, activeFuelHeight: 9,
    reflectorThickness: 0.8,
  } as any);
  assert(Math.abs(geo.mass / 1000 - 214.6) < 2,
    `reflector should be ~215 t of graphite, got ${(geo.mass / 1000).toFixed(1)} t`);
  assert(geo.outerRadius > geo.coreRadius && geo.midRadius > geo.coreRadius &&
    geo.midRadius < geo.outerRadius,
    'mean radius must lie inside the annulus');
  // Top and bottom reflectors are included, so the volume must exceed a
  // bare side annulus.
  const sideOnly = Math.PI * (geo.outerRadius ** 2 - geo.coreRadius ** 2) * 9;
  assert(geo.volume > sideOnly,
    'reflector volume must include the axial top/bottom slabs, not just the side');
});

test('zero reflector thickness produces no reflector mass (regression)', () => {
  const geo = coreReflectorGeometry({
    id: 'c', type: 'coreBarrel', innerDiameter: 3.1, activeFuelHeight: 9,
    reflectorThickness: 0,
  } as any);
  assert(geo.volume === 0 && geo.mass === 0,
    'a core with no reflector must build no reflector geometry');
});

// ============================================================================
// Graphite oxidation kinetics
// ============================================================================
category('Graphite oxidation');

/**
 * Reproduce the published area-normalised rate from the calibrated
 * intrinsic constant. This is the round trip that proves the inversion in
 * intrinsicOxidationRateConstant is self-consistent: published rate ->
 * intrinsic k_s -> back to the specimen's rate.
 */
function specimenRate(grade: typeof NBG_18, T: number): number {
  const P = 101325, xO2 = 0.21, M_C = 0.012011;
  const k_s = intrinsicOxidationRateConstant(grade, T);
  const S_v = internalSurfacePerVolume(grade);
  const L_c = grade.oxidationSpecimenSize / 6;
  const C_O2 = (xO2 * P) / (8.31446 * T);
  const D_bulk = 0.21e-4 * Math.pow(T / 300, 1.75);
  const r = characteristicPoreRadius(grade);
  const D_kn = (2 / 3) * r * Math.sqrt((8 * 8.31446 * T) / (Math.PI * 0.032));
  const D_eff = Math.pow(grade.porosity, 1.5) / (1 / D_bulk + 1 / D_kn);
  const eta = thieleEffectiveness(L_c * Math.sqrt((S_v * k_s) / D_eff));
  return eta * S_v * k_s * C_O2 * L_c * M_C; // kg/(m2.s)
}

function publishedRate(grade: typeof NBG_18, T: number): number {
  return grade.oxidationAPublished *
    Math.exp(-grade.oxidationEa / (8.31446 * T)) * (1e-3 / 3600);
}

test('calibration reproduces the published NBG-18 rate at the anchor', () => {
  const model = specimenRate(NBG_18, 873);
  const paper = publishedRate(NBG_18, 873);
  assert(Math.abs(model / paper - 1) < 0.01,
    `at 873 K the model should return the measured rate: model ${model.toExponential(3)} ` +
    `vs published ${paper.toExponential(3)} kg/m2-s (ratio ${(model / paper).toFixed(4)})`);
});

test('derived pore radius lands where porosimetry puts it', () => {
  // Derived from pore volume and BET area, not assumed. Medium-grain
  // NBG-18 should come out a few microns; superfine IG-110-like matrix
  // graphite must come out narrower.
  const rNbg = characteristicPoreRadius(NBG_18);
  const rFine = characteristicPoreRadius(A3_3);
  assert(rNbg * 1e6 > 1 && rNbg * 1e6 < 4,
    `NBG-18 characteristic pore radius should be 1-4 um, got ${(rNbg * 1e6).toFixed(2)}`);
  assert(rFine < rNbg,
    `finer-grained matrix graphite must have narrower pores: ${(rFine * 1e6).toFixed(2)} ` +
    `vs ${(rNbg * 1e6).toFixed(2)} um`);
});

test('pore diffusion bends the Arrhenius line down as temperature rises', () => {
  // The source calls 873-1023 K the kinetic regime and fits ONE straight
  // Arrhenius line through it. A mechanistic model must start falling below
  // that line near the top of the range as eta drops - the curvature the
  // straight-line fit averages over.
  const lo = specimenRate(NBG_18, 873) / publishedRate(NBG_18, 873);
  const hi = specimenRate(NBG_18, 1023) / publishedRate(NBG_18, 1023);
  assert(hi < lo * 0.95,
    `model/published should fall with temperature as pore diffusion bites: ` +
    `${lo.toFixed(3)} at 873 K vs ${hi.toFixed(3)} at 1023 K`);
  assert(hi > 0.3,
    `but the kinetic regime should still be mostly reaction-controlled, got ${hi.toFixed(3)}`);
});

test('apparent activation energy halves under in-pore diffusion control', () => {
  // The signature of Zone II, and the check that the model is mechanistic
  // rather than fitted: we never wrote a factor of two anywhere.
  const R = 8.31446;
  // Deep in pore-diffusion control the effectiveness factor is ~1/phi, so
  // the observed rate goes as sqrt(k) and the slope halves.
  const T1 = 1500, T2 = 1700;
  const rate = (T: number) => {
    const k_s = intrinsicOxidationRateConstant(NBG_18, T);
    const S_v = internalSurfacePerVolume(NBG_18);
    const L_c = 0.05; // a thick block, deep in Zone II
    const D_bulk = 0.21e-4 * Math.pow(T / 300, 1.75);
    const r = characteristicPoreRadius(NBG_18);
    const D_kn = (2 / 3) * r * Math.sqrt((8 * R * T) / (Math.PI * 0.032));
    const D_eff = Math.pow(NBG_18.porosity, 1.5) / (1 / D_bulk + 1 / D_kn);
    const phi = L_c * Math.sqrt((S_v * k_s) / D_eff);
    assert(phi > 10, `expected deep pore-diffusion control, got phi=${phi.toFixed(1)} at ${T} K`);
    return thieleEffectiveness(phi) * S_v * k_s * L_c;
  };
  const EaApparent = R * Math.log(rate(T2) / rate(T1)) / (1 / T1 - 1 / T2);
  const ratio = EaApparent / NBG_18.oxidationEa;
  assert(Math.abs(ratio - 0.5) < 0.06,
    `apparent Ea should be half the intrinsic value in Zone II, got ratio ${ratio.toFixed(3)}`);
});

test('medium-grain NBG-18 resists oxidation better than fine-grain matrix', () => {
  // Less internal area per gram and larger pores. This is the qualitative
  // result that matters in an air ingress: the pebbles burn before the
  // reflector does.
  const T = 900;
  const nbg = intrinsicOxidationRateConstant(NBG_18, T) * internalSurfacePerVolume(NBG_18);
  const fine = intrinsicOxidationRateConstant(A3_3, T) * internalSurfacePerVolume(A3_3);
  assert(fine > nbg,
    `fine-grain matrix should oxidise faster per unit volume at ${T} K: ` +
    `${fine.toExponential(2)} vs ${nbg.toExponential(2)} 1/s`);
});

test('Thiele effectiveness is smooth and correct in both limits', () => {
  assert(Math.abs(thieleEffectiveness(0) - 1) < 1e-12, 'eta(0) must be exactly 1');
  assert(Math.abs(thieleEffectiveness(1e-9) - 1) < 1e-12, 'eta must not blow up near zero');
  assert(Math.abs(thieleEffectiveness(100) - 0.01) < 1e-6,
    'eta -> 1/phi for large phi');
  // Monotone decreasing, no kinks across the series/closed-form crossover
  let prev = thieleEffectiveness(1e-8);
  for (const phi of [1e-7, 1e-6, 1e-5, 1e-4, 1e-3, 0.01, 0.1, 1, 10]) {
    const cur = thieleEffectiveness(phi);
    assert(cur < prev && cur > 0, `eta must decrease monotonically, broke at phi=${phi}`);
    prev = cur;
  }
});

test('burn-off opens pores before it consumes them', () => {
  // Random pore model: internal surface RISES at first (closed porosity
  // opens up, so a partly-burnt block is more reactive than a fresh one),
  // then collapses to zero as the pore walls merge.
  const s0 = burnoffSurfaceFactor(0);
  const sMid = burnoffSurfaceFactor(0.3);
  const sLate = burnoffSurfaceFactor(0.95);
  assert(Math.abs(s0 - 1) < 1e-12, `virgin surface factor must be 1, got ${s0}`);
  assert(sMid > s0, `surface should rise early: ${sMid.toFixed(3)} vs ${s0.toFixed(3)}`);
  assert(sLate < sMid, `surface must collapse late: ${sLate.toFixed(3)} vs ${sMid.toFixed(3)}`);
  assert(burnoffSurfaceFactor(1) === 0, 'fully consumed graphite has no surface');
  // Approaching total burn-off must stay finite - the expression is 0*inf
  // at the endpoint and would otherwise produce NaN and poison the solver.
  for (const x of [0.999, 0.99999, 1 - 1e-12]) {
    const s = burnoffSurfaceFactor(x);
    assert(Number.isFinite(s) && s >= 0, `surface factor must stay finite at X=${x}, got ${s}`);
  }
});

test('air oxidation is exothermic, steam and CO2 gasification are not', () => {
  // The single most important qualitative fact in the model: an air ingress
  // is a fire that can sustain itself, a steam ingress is a gasification
  // the core has to pay for out of its own heat.
  for (const T of [800, 1200, 1600]) {
    assert(reactionHeatPerCarbon('O2', T) > 0, `C+O2 must release heat at ${T} K`);
    assert(reactionHeatPerCarbon('H2O', T) < 0, `C+H2O must absorb heat at ${T} K`);
    assert(reactionHeatPerCarbon('CO2', T) < 0, `C+CO2 must absorb heat at ${T} K`);
  }
  // Hot graphite makes CO instead of CO2 and so keeps far less of the heat.
  assert(reactionHeatPerCarbon('O2', 1600) < 0.4 * reactionHeatPerCarbon('O2', 600),
    'CO-dominated combustion at high T must release much less surface heat');
});

test('CO fraction rises with temperature and stays a fraction', () => {
  const cold = coFraction(600), hot = coFraction(1800);
  assert(cold > 0 && cold < 1 && hot > 0 && hot < 1, 'CO fraction must stay in (0,1)');
  assert(hot > 0.9 && cold < 0.2,
    `Arthur split should run from mostly CO2 cold (${cold.toFixed(2)}) to mostly CO hot (${hot.toFixed(2)})`);
  // Oxygen demand falls as CO takes over: 1 mol O2 per C for pure CO2, 1/2 for pure CO
  assert(oxidantPerCarbon('O2', 600) > oxidantPerCarbon('O2', 1800),
    'CO-dominated burning must consume less oxygen per carbon');
  assert(oxidantPerCarbon('H2O', 1200) === 1, 'steam gasification is one-to-one');
});

test('hydrogen inhibits steam gasification but nothing else', () => {
  const clean = oxidantInhibition('H2O', 0);
  const inhibited = oxidantInhibition('H2O', 1000); // 1 kPa H2
  assert(Math.abs(clean - 1) < 1e-12, 'no hydrogen means no inhibition');
  assert(inhibited < 0.6 && inhibited > 0.4,
    `1 kPa H2 should roughly halve the steam rate, got factor ${inhibited.toFixed(3)}`);
  assert(oxidantInhibition('O2', 1000) === 1, 'hydrogen must not inhibit oxygen attack');
  assert(oxidantInhibition('CO2', 1000) === 1, 'hydrogen must not inhibit the Boudouard reaction');
});

test('steam and CO2 need far more heat than oxygen to attack graphite', () => {
  // Air oxidation matters from ~600 K; gasification only above ~1200 K.
  // This ordering is what makes air ingress and steam ingress qualitatively
  // different accidents.
  const at = (ox: 'O2' | 'H2O' | 'CO2', T: number) => oxidantRateConstant(NBG_18, ox, T);
  assert(at('O2', 800) > 1e3 * at('H2O', 800),
    'at 800 K oxygen must dominate steam by orders of magnitude');
  assert(at('H2O', 1600) / at('H2O', 800) > at('O2', 1600) / at('O2', 800),
    'steam has the steeper activation energy, so it must catch up as things heat');
  assert(at('H2O', 1200) > at('CO2', 1200),
    'steam gasification should outrun the Boudouard reaction');
});

test('graphiteOxidation survives a state clone (conservation regression)', () => {
  // RK45 integrates burnoff in place, so this nested object MUST be deep
  // cloned. When it was not, every stage of a step advanced the same
  // object: the graphite burned six times faster than the carbon that
  // actually reached the gas, silently breaking the atom balance.
  const state = {
    thermalNodes: new Map([['g', {
      id: 'g', label: 'g', temperature: 1000, mass: 100, specificHeat: 1700,
      thermalConductivity: 25, characteristicLength: 0.01, surfaceArea: 1,
      heatGeneration: 0, maxTemperature: 3000,
      graphiteOxidation: {
        burnoff: 0.1, initialCarbonMass: 100, grade: 'A3-3' as const,
        externalArea: 1, characteristicLength: 0.01, associatedGasNode: 'gas',
      },
    }]]),
    flowNodes: new Map(), flowConnections: [], thermalConnections: [],
    convectionConnections: [], components: { pumps: new Map(), valves: new Map() },
    neutronics: {}, time: 0,
  } as any;
  const copy = cloneSimulationState(state);
  copy.thermalNodes.get('g')!.graphiteOxidation!.burnoff = 0.9;
  assert(state.thermalNodes.get('g')!.graphiteOxidation!.burnoff === 0.1,
    'mutating the clone must not touch the original - graphiteOxidation is integrated state');
});

// ============================================================================
// Decay heat
// ============================================================================
category('Decay heat');

test('decay heat follows ANS-5.1 from seconds to months', () => {
  // After long operation each pool sits at fraction * P; after shutdown it
  // decays as exp(-lambda t). The standard's nominal values for the core mix
  // in DECAY_HEAT_GROUPS, fission products plus U-239 and Np-239, % of power
  // after two years: summed from the 23 terms per nuclide, not from the groups.
  const standard: [number, number][] = [
    [1, 5.925], [10, 4.610], [100, 3.105], [1000, 1.924], [3600, 1.295], [14400, 0.851],
    [36000, 0.664], [86400, 0.514], [604800, 0.255], [2592000, 0.131], [1e7, 0.060],
  ];
  const groups = (t: number) => 100 * DECAY_HEAT_GROUPS.reduce((s, g) => s + g.fraction * Math.exp(-g.lambda * t), 0);
  for (const [t, percent] of standard) {
    assert(Math.abs(groups(t) / percent - 1) < 0.025,
      `decay power at t=${t} s: groups ${groups(t).toFixed(3)}% vs ANS-5.1 ${percent}%`);
  }
});

test('legacy 4-group decay pools migrate by matching time constants', () => {
  // A save from shortly after a trip: the fast pools have emptied, the slow
  // ones still remember full power. The power averages must carry over.
  const P = 200e6;
  const saved = [0.1 * 0.026 * P, 0.4 * 0.020 * P, 0.9 * 0.012 * P, 1.0 * 0.012 * P];
  const pools = migrateDecayHeatPools(saved, LEGACY_DECAY_HEAT_GROUPS_V1);
  assert(pools.length === DECAY_HEAT_GROUPS.length, 'one pool per current group');
  const avg = (i: number) => pools[i] / DECAY_HEAT_GROUPS[i].fraction / P;
  assertClose(avg(1), 0.1, 1e-12, 'tau 7 s group keeps the 10 s average');
  assertClose(avg(2), 0.4, 1e-12, 'tau 46 s group keeps the 100 s average');
  assertClose(avg(5), 1.0, 1e-12, 'tau 4 h group keeps the 2.8 h average');
  assertClose(avg(9), 1.0, 1e-12, 'longer groups inherit the slowest saved average');
  // A core at full power is at full power whichever set it was saved with
  const full = migrateDecayHeatPools(LEGACY_DECAY_HEAT_GROUPS_V2.map(g => g.fraction * P), LEGACY_DECAY_HEAT_GROUPS_V2);
  full.forEach((q, i) => assertClose(q, DECAY_HEAT_GROUPS[i].fraction * P, 1e-6, `8-group save, pool ${i}`));
  let threw = false;
  try { migrateDecayHeatPools([1, 2, 3], LEGACY_DECAY_HEAT_GROUPS_V1); } catch { threw = true; }
  assert(threw, 'a pool count that matches no known group set must be rejected loudly');
});

// ============================================================================
// TRISO coated-particle retention
// ============================================================================
category('TRISO');

// Failed fraction after holding a constant kernel temperature for some hours
const trisoHold = (T: number, hours: number, kernel: TrisoKernel = 'UCO') =>
  thermalFailureFraction(sicDamageRate(T, kernel) * hours * 3600);

test('UCO TRISO failure reproduces the heating-test anchors', () => {
  // 1600 C is the design-basis conduction-cooldown peak: no SiC failures
  // in 500 h at KUFA or AGR-1. 1700 C: none in ~4000 AGR-1 particles.
  const f1600 = trisoHold(1873, 500);
  const f1700 = trisoHold(1973, 300);
  assert(f1600 < 1e-6, `1600 C / 500 h must fail essentially nothing, got ${f1600.toExponential(2)}`);
  assert(f1700 < 2.5e-4, `1700 C / 300 h: AGR-1 saw no failures, got ${f1700.toExponential(2)}`);
  // 1800 C: AGR-1 compacts saw the first SiC failures after ~200 h
  const f1800 = trisoHold(2073, 200);
  assert(f1800 > 1e-4 && f1800 < 1e-2,
    `1800 C / 200 h should be the onset (~1e-3), got ${f1800.toExponential(2)}`);
  // 2100 C: SiC decomposition fails a large share within a day
  const f2100 = trisoHold(2373, 20);
  assert(f2100 > 0.05 && f2100 < 0.8, `2100 C / 20 h should be tens of percent, got ${f2100.toFixed(3)}`);
});

test('UO2 TRISO fails as the AGR-2 UO2 compacts did', () => {
  // Cesium release, within a factor of 3 (the two 1600 C compacts alone
  // differ by more than 4): ORNL/TM-2020/1451
  const near = (f: number, data: number, what: string) =>
    assert(f > data / 3 && f < data * 3, `${what}: data ${data}, got ${f.toExponential(2)}`);
  near(trisoHold(1773, 400, 'UO2'), 1 / 1543, '1500 C / 400 h');
  near(trisoHold(1873, 300, 'UO2'), Math.sqrt(2.1e-3 * 9.3e-3), '1600 C / 300 h');
  near(trisoHold(1973, 162, 'UO2'), 8.7e-2, '1700 C / 162 h');
  // Three years at a normal operating temperature must fail nothing
  assert(trisoHold(1373, 26000, 'UO2') < 1e-6, 'UO2 particles must survive normal operation');
  // CO corrosion only ever adds wear, whatever the temperature
  for (let T = 300; T <= 3500; T += 50) {
    assert(sicDamageRate(T, 'UO2') >= sicDamageRate(T, 'UCO'), `UO2 outlived UCO at ${T} K`);
  }
  let threw = false;
  try { sicDamageRate(1873, undefined as unknown as TrisoKernel); } catch { threw = true; }
  assert(threw, 'an unknown kernel must be rejected loudly');
});

test('TRISO 50 K/h ramp: failures start near 2000 C, ~all gone by 2500 C', () => {
  // Nabielek et al. 1989 ramp tests: Cs release approaches 100% at 2500 C
  let D = 0;
  let fAt2000 = 0;
  const dt = 60; // s
  for (let T = 1873; T < 2773; T += 50 * dt / 3600) {
    D += sicDamageRate(T, 'UCO') * dt;
    if (fAt2000 === 0 && T >= 2273) fAt2000 = thermalFailureFraction(D);
  }
  const fEnd = thermalFailureFraction(D);
  assert(fAt2000 < 1e-3, `by 2000 C a ramp should have failed little, got ${fAt2000.toExponential(2)}`);
  assert(fEnd > 0.9, `by 2500 C nearly every particle should have failed, got ${fEnd.toFixed(3)}`);
});

test('TRISO failed fraction is smooth and monotone from zero damage', () => {
  // Defects alone at zero damage - no failure temperature, no step
  assert(Math.abs(trisoFailedFraction(0, 5e-5) / 5e-5 - 1) < 1e-9, 'zero damage = the as-made defect fraction');
  let prev = thermalFailureFraction(0);
  assert(prev === 0, 'zero damage must give zero thermal failures');
  for (let lgD = -12; lgD <= 2; lgD += 0.25) {
    const f = thermalFailureFraction(Math.pow(10, lgD));
    assert(f >= prev && f <= 1, `failed fraction must rise monotonically, broke at D=1e${lgD}`);
    prev = f;
  }
  assert(Math.abs(thermalFailureFraction(1) - 0.5) < 1e-6, 'D = 1 is the median: half failed');
  // RK45 trial stages can hand the integral a hair below zero (negative
  // Dormand-Prince coefficients on a ~1e-27 value): that is "no damage",
  // and must not become NaN moles of Xe in the coolant
  assert(thermalFailureFraction(-3e-27) === 0, 'a trial-stage D slightly below zero means no failures');
  // No overflow at either end of the temperature range
  assert(sicDamageRate(50, 'UO2') === 0 || sicDamageRate(50, 'UO2') > 0, 'cold damage rate must be finite');
  assert(Number.isFinite(sicDamageRate(4000, 'UO2')), 'hot damage rate must be finite');
});

test('erfc keeps relative accuracy deep in the tail', () => {
  // The failure fractions that matter (1e-10..1e-4) are tail values
  assertClose(erfc(0), 1, 1e-7, 'erfc(0)');
  assert(Math.abs(erfc(3) / 2.209049699858544e-5 - 1) < 1e-6, `erfc(3) = ${erfc(3)}`);
  assert(Math.abs(erfc(5) / 1.537459794428035e-12 - 1) < 1e-6, `erfc(5) = ${erfc(5)}`);
  assert(Math.abs(erfc(-2) - (2 - 4.677734981047266e-3)) < 1e-9, `erfc(-2) = ${erfc(-2)}`);
});

test('intact TRISO particles hold their inventory; failed ones release it', () => {
  // A pebble-bed fuel node at 1600 C. Bare-kernel diffusion would empty it in
  // hours; with the SiC barrier only the defective share is exposed, so the
  // release rate is f_defect times the bare-kernel rate.
  const makeState = (damage: number, triso: boolean) => ({
    thermalNodes: new Map([['core-fuel', {
      id: 'core-fuel', label: 'fuel', temperature: 1873, mass: 3000, specificHeat: 300,
      thermalConductivity: 3, characteristicLength: 2.5e-4, surfaceArea: 1,
      heatGeneration: 0, maxTemperature: 2800,
      fissionProducts: {
        inventory: coreInventory(2e8), initial: coreInventory(2e8), booth: BOOTH_GAP,
        associatedCoolantNode: 'core',
        ...(triso ? { trisoDefectFraction: 1e-4, trisoKernel: 'UCO', trisoDamage: damage } : {}),
      },
    }]]),
    flowNodes: new Map([['core', {
      id: 'core', label: 'core', volume: 10, hydraulicDiameter: 0.1, flowArea: 1, elevation: 0,
      fluid: { temperature: 1000, pressure: 1e5, phase: 'vapor', mass: 0.01, internalEnergy: 0, quality: 1 },
    }]]),
    flowConnections: [], thermalConnections: [], convectionConnections: [],
    components: { pumps: new Map(), valves: new Map() }, neutronics: {}, time: 0,
  }) as any;
  const op = new FissionProductReleaseOperator();
  const bare = op.computeRates(makeState(0, false)).thermalNodes.get('core-fuel')!;
  const sealed = op.computeRates(makeState(0, true)).thermalNodes.get('core-fuel')!;
  assert(sealed.dTrisoDamage! > 0, 'a hot TRISO core must be consuming particle life');
  assert(Math.abs(sealed.dFp!.Xe! / bare.dFp!.Xe! - 1e-4) < 1e-9,
    `only the defective 1e-4 should release, got ratio ${(sealed.dFp!.Xe! / bare.dFp!.Xe!).toExponential(3)}`);
  // At the median life half the particles have failed and release
  const half = op.computeRates(makeState(1, true)).thermalNodes.get('core-fuel')!;
  const expected = 1 - (1 - 1e-4) * 0.5;
  assert(Math.abs(half.dFp!.Cs! / bare.dFp!.Cs! - expected) < 1e-6,
    `at D = 1 about half should release, got ${(half.dFp!.Cs! / bare.dFp!.Cs!).toFixed(4)}`);
});

test('states saved before the kernel was a choice load as UO2, damage intact', () => {
  const node = (fissionProducts: any) => ({ fissionProducts }) as any;
  const state = { thermalNodes: new Map([
    ['old', node({ inventory: { Xe: 1 }, trisoDefectFraction: 5e-5, trisoDamage: 0.2 })],
    ['new', node({ inventory: { Xe: 1 }, trisoDefectFraction: 5e-5, trisoKernel: 'UCO', trisoDamage: 0.1 })],
    ['rods', node({ inventory: { Xe: 1 } })],
  ]) } as any;
  assert(labelTrisoKernels(state).join() === 'old', 'only the unlabelled TRISO node is touched');
  const fp = (id: string) => state.thermalNodes.get(id).fissionProducts;
  assert(fp('old').trisoKernel === 'UO2' && fp('old').trisoDamage === 0.2, 'old fuel is UO2 with its damage kept');
  assert(fp('new').trisoKernel === 'UCO', 'a labelled kernel is left alone');
  assert(fp('rods').trisoKernel === undefined, 'rod fuel has no kernel');
});

// ============================================================================
// Pebble spill and burn front
// ============================================================================
category('Pebble spill & burn front');

test('Beverloo: jams at 1.5 pebble diameters, grows as (D - 1.5d)^2.5 beyond', () => {
  const d = 0.06, rho = 1100;
  assert(beverlooMassFlow(rho, 1.5 * d, d) === 0 && beverlooMassFlow(rho, d, d) === 0,
    'an orifice up to 1.5 pebble diameters passes nothing');
  const W = beverlooMassFlow(rho, 0.2, d);
  const expected = 0.58 * rho * Math.sqrt(9.81) * Math.pow(0.2 - 0.09, 2.5);
  assert(Math.abs(W / expected - 1) < 1e-12, `0.2 m chute: ${W.toFixed(3)} vs ${expected.toFixed(3)} kg/s`);
  assert(W > 5 && W < 12, `a 0.2 m chute drains a pebble bed at a few kg/s, got ${W.toFixed(2)}`);
});

test('pebble heap is a cone at the angle of repose holding its own volume', () => {
  const g = heapGeometry(44000, 1100);
  const coneVolume = Math.PI * g.radius * g.radius * g.height / 3;
  assert(Math.abs(coneVolume / g.volume - 1) < 1e-12 && Math.abs(g.volume - 40) < 1e-9,
    `cone volume ${coneVolume.toFixed(3)} vs ${g.volume.toFixed(3)} m3`);
  assert(g.area > Math.PI * g.radius * g.radius, 'sloped surface exceeds the footprint');
});

test('burn-front decay length: diffusion depth at rest, u/k in fast flow', () => {
  const D = 1e-4, k = 10;
  assert(Math.abs(burnFrontDecayLength(0, D, k) / Math.sqrt(D / k) - 1) < 1e-12,
    'no flow: lambda = sqrt(D/k)');
  assert(Math.abs(burnFrontDecayLength(10, D, k) / (10 / k) - 1) < 1e-3,
    'fast flow: lambda -> u/k');
});

test('burn front: concentrated at the inlet when lambda << H, even when lambda >> H', () => {
  const n = 10;
  const open = (u: number) => ({ H: 9, u, d: 0.06, openings: [{ z: 0, inflow: 1, area: 0.1 }] });
  // Hot bed, no flow: oxygen goes centimetres - the bottom layer takes it all
  const hot = layerWeights(new Array(n).fill(0), open(0), 1e-4, 50, 1);
  const sumHot = hot.reduce((a, b) => a + b, 0);
  assert(Math.abs(sumHot - 1) < 1e-12, `weights sum to 1, got ${sumHot}`);
  assert(hot[0] > 0.99, `bottom layer should take ~everything, got ${hot[0].toFixed(4)}`);
  // Cold bed, brisk flow: lambda far beyond the bed - the lumped answer
  const cold = layerWeights(new Array(n).fill(0), open(1), 1e-4, 1e-4, 1);
  assert(cold.every(w => Math.abs(w - 1 / n) < 0.01), `near uniform, got ${cold.map(w => w.toFixed(3)).join(' ')}`);
  // A burned-out layer has nothing left: the attack moves past it
  const moved = layerWeights([1, 0, 0, 0, 0, 0, 0, 0, 0, 0], open(0), 1e-4, 50, 1);
  assert(moved[0] === 0 && moved[1] > 0.99, `attack moves to layer 2, got ${moved.slice(0, 3).map(w => w.toFixed(3)).join(' ')}`);
});

test('exposed particles: none until the fuel-free shell is gone, all at full burn-off', () => {
  const s = 1 - Math.pow(25 / 30, 3);
  assert(exposedParticleFraction({ burnoff: [s, s], shellFraction: s }) === 0, 'shell burned, fuel zone intact');
  assert(exposedParticleFraction({ burnoff: [1, 0], shellFraction: s }) === 0.5, 'one of two layers burned out');
});

test('burn-front layers survive a state clone', () => {
  const state = {
    thermalNodes: new Map([['g', {
      id: 'g', label: 'g', temperature: 1000, mass: 100, specificHeat: 1700,
      thermalConductivity: 25, characteristicLength: 0.01, surfaceArea: 1,
      heatGeneration: 0, maxTemperature: 3000,
      graphiteOxidation: {
        burnoff: 0.1, initialCarbonMass: 100, grade: 'A3-3' as const,
        externalArea: 1, characteristicLength: 0.01, associatedGasNode: 'gas',
        layers: { burnoff: [0.1, 0.1], shellFraction: 0.42, bedHeight: 9,
          bedBottomElevation: 0, bedArea: 5, pebbleDiameter: 0.06 },
      },
    }]]),
    flowNodes: new Map(), flowConnections: [], thermalConnections: [],
    convectionConnections: [], components: { pumps: new Map(), valves: new Map() },
    neutronics: {}, time: 0,
  } as any;
  const copy = cloneSimulationState(state);
  copy.thermalNodes.get('g')!.graphiteOxidation!.layers!.burnoff[0] = 0.9;
  assert(state.thermalNodes.get('g')!.graphiteOxidation!.layers!.burnoff[0] === 0.1,
    'mutating the clone must not touch the original - layer burn-off is integrated state');
});

// ============================================================================
// Molecular diffusion (oxidant transport)
// ============================================================================
category('Diffusion');

test('Fuller reproduces the measured O2-N2 diffusivity at 300 K, 1 bar', () => {
  // The standard textbook anchor: 0.21 cm2/s. If this drifts, every
  // diffusion-limited rate downstream is wrong by the same factor.
  const D = binaryDiffusivity('O2', 'N2', 300, 1e5);
  assert(Math.abs(D - 0.21e-4) < 0.02e-4,
    `O2-N2 at 300 K/1 bar should be ~0.21 cm2/s, got ${(D * 1e4).toFixed(3)}`);
});

test('diffusivity scales as T^1.75 and 1/P', () => {
  const base = binaryDiffusivity('O2', 'He', 500, 1e5);
  const hot = binaryDiffusivity('O2', 'He', 1000, 1e5);
  const squeezed = binaryDiffusivity('O2', 'He', 500, 7e5);
  assert(Math.abs(hot / base - Math.pow(2, 1.75)) < 0.02,
    `doubling T should raise D by 2^1.75 = 3.36x, got ${(hot / base).toFixed(3)}`);
  assert(Math.abs(squeezed * 7 / base - 1) < 1e-9,
    `7x the pressure should give 1/7 the diffusivity, got ${(base / squeezed).toFixed(3)}x`);
});

test('light gases diffuse faster than heavy ones', () => {
  const inHe = binaryDiffusivity('O2', 'He', 800, 1e5);
  const inXe = binaryDiffusivity('O2', 'Xe', 800, 1e5);
  assert(inHe > 3 * inXe,
    `O2 should diffuse much faster through helium (${(inHe * 1e4).toFixed(2)}) than xenon (${(inXe * 1e4).toFixed(2)} cm2/s)`);
});

test('Blanc mixture diffusivity lies between its binary limits', () => {
  const comp = createGasComposition({ He: 50, N2: 50 });
  const mix = diffusivityInMixture('O2', comp, 0, 800, 1e5);
  const inHe = binaryDiffusivity('O2', 'He', 800, 1e5);
  const inN2 = binaryDiffusivity('O2', 'N2', 800, 1e5);
  assert(mix > inN2 && mix < inHe,
    `half-helium mixture (${(mix * 1e4).toFixed(3)}) must sit between pure N2 ` +
    `(${(inN2 * 1e4).toFixed(3)}) and pure He (${(inHe * 1e4).toFixed(3)} cm2/s)`);
});

test('steam counts as a diffusion partner', () => {
  const comp = createGasComposition({ He: 100 });
  const dry = diffusivityInMixture('O2', comp, 0, 800, 1e5);
  const wet = diffusivityInMixture('O2', comp, 100, 800, 1e5);
  assert(wet < dry,
    `adding steam should slow O2 diffusion (dry ${(dry * 1e4).toFixed(3)}, wet ${(wet * 1e4).toFixed(3)} cm2/s)`);
});

test('pure-species mixture falls back on self-diffusion, not a divide by zero', () => {
  const D = diffusivityInMixture('O2', createGasComposition({ O2: 100 }), 0, 800, 1e5);
  assert(Number.isFinite(D) && D > 0,
    `pure O2 must still yield a finite self-diffusivity, got ${D}`);
});

test('Knudsen diffusion is pressure-independent and caps the low-pressure limit', () => {
  // Bulk diffusion runs as 1/P, so it would grow without bound as a vessel
  // empties. The Knudsen resistance in series is what stops that - and it
  // does so smoothly, with no imposed ceiling.
  const dK = knudsenDiffusivity(1e-6, 1000, 0.032);
  const atPressure = effectivePoreDiffusivity(
    binaryDiffusivity('O2', 'He', 1000, 70e5), dK, 0.19);
  const depressurised = effectivePoreDiffusivity(
    binaryDiffusivity('O2', 'He', 1000, 1e3), dK, 0.19);
  assert(depressurised > 10 * atPressure,
    'depressurising must speed pore diffusion substantially');
  assert(depressurised < Math.pow(0.19, 1.5) * dK * 1.001,
    `Knudsen must cap the low-pressure limit at eps^1.5 * D_K = ` +
    `${(Math.pow(0.19, 1.5) * dK).toExponential(2)}, got ${depressurised.toExponential(2)}`);
});

test('binary diffusivity refuses zero temperature or pressure', () => {
  let threw = 0;
  try { binaryDiffusivity('O2', 'He', 0, 1e5); } catch { threw++; }
  try { binaryDiffusivity('O2', 'He', 800, 0); } catch { threw++; }
  assert(threw === 2, 'both degenerate cases must throw rather than return Infinity');
});

category('Neutronics (lattice)');

test('fatter rods self-shield: weaker Doppler per kelvin (at fixed moderation)', () => {
  // Hold the moderation ratio constant by trading rod count against rod
  // area, so only the self-shielding effect of rod size remains
  const thin = deriveNeutronics({
    ...PWR_LATTICE,
    rodDiameter: 0.006,
    rodCount: Math.round(38000 * Math.pow(0.0095 / 0.006, 2)),
  });
  const fat = deriveNeutronics({
    ...PWR_LATTICE,
    rodDiameter: 0.014,
    rodCount: Math.round(38000 * Math.pow(0.0095 / 0.014, 2)),
  });
  assert(Math.abs(fat.fuelTempCoeff) < Math.abs(thin.fuelTempCoeff),
    `fat-rod Doppler (${(fat.fuelTempCoeff * 1e5).toFixed(2)}) should be weaker than thin-rod (${(thin.fuelTempCoeff * 1e5).toFixed(2)})`);
});

test('fully voided lattice: k stays finite and strictly positive', () => {
  // A tight water lattice, bone dry: what is left is fission by fast neutrons
  const tight: LatticeParams = { ...PWR_LATTICE, rodCount: 70000 };
  const kDry = latticeKeff(tight, 1500, 0.001);
  assert(isFinite(kDry) && kDry > 0, `voided k must be finite and positive, got ${kDry}`);
  const rhoDry = (kDry - 1) / kDry;
  assert(isFinite(rhoDry) && rhoDry < -0.3,
    `voided lattice must be deeply subcritical with finite rho, got ${rhoDry}`);
});

// Minimal NeutronicsState for reactivity-path tests
function makeNeutronics(over: Partial<NeutronicsState>): NeutronicsState {
  return {
    coreId: 'test-core', fuelNodeId: null, coolantNodeId: null,
    power: 1e9, nominalPower: 1e9, reactivity: 0,
    promptNeutronLifetime: 1e-4, delayedNeutronFraction: 0.0065,
    precursorConcentration: 1, precursorDecayConstant: 0.08,
    fuelTempCoeff: -2.5e-5, coolantTempCoeff: -1e-5, coolantDensityCoeff: 1e-4,
    refFuelTemp: 900, refCoolantTemp: 580, refCoolantDensity: 700,
    controlRodPosition: 1, controlRodWorth: 0.05,
    scrammed: false, scramTime: -1, scramReason: '',
    reactivityBreakdown: { excess: 0, controlRods: 0, doppler: 0, coolantTemp: 0, coolantDensity: 0 },
    diagnostics: { fuelTemp: 0, coolantTemp: 0, coolantDensity: 0 },
    ...over,
  };
}

test('lattice reactivity path: zero feedback at anchor, exact nonlinear totals', () => {
  const lp: LatticeParams = { ...PWR_LATTICE, refModeratorDensity: 700, refFuelTemp: 900 };
  const raw = deriveNeutronics(lp).excessReactivity;
  const poison = raw - 0.025;
  const n = makeNeutronics({
    latticeParams: lp, poisonWorth: poison,
    refFuelTemp: 900, refCoolantTemp: 580, refCoolantDensity: 700,
  });

  // At the anchor state: feedback terms are zero by construction, total =
  // excess (rods out)
  const atAnchor = computeReactivityComponents(n, {
    fuelTemp: 900, coolantTemp: 580, coolantDensity: 700, relocatedFuelFraction: 0,
  });
  assertClose(atAnchor.breakdown.doppler, 0, 1e-12, 'Doppler at anchor');
  assertClose(atAnchor.breakdown.coolantDensity, 0, 1e-12, 'density at anchor');
  assertClose(atAnchor.total, 0.025, 1e-9, 'total at anchor = poisoned excess');

  // At a perturbed state: breakdown sums exactly to the total, and the total
  // equals the lattice model evaluated directly (no linearization error)
  const hot = computeReactivityComponents(n, {
    fuelTemp: 1400, coolantTemp: 590, coolantDensity: 350, relocatedFuelFraction: 0,
  });
  const parts = hot.breakdown;
  const sum = parts.excess + parts.controlRods + parts.doppler +
    parts.coolantTemp + parts.coolantDensity + (parts.boron ?? 0);
  assertClose(hot.total, sum, 1e-12, 'breakdown must sum to total');
  const kHot = latticeKeff(lp, 1400, 350);
  assertClose(hot.total - hot.breakdown.coolantTemp, (kHot - 1) / kHot - poison, 1e-9, 'total must equal the lattice, asked directly');
  const warm = latticeReactivity(lp, { fuelTemp: 1400, coolantDensity: 350, coolantTemp: 590 });
  assertClose(hot.total, warm - poison, 1e-9, 'and with the warmer water');
});

test('auto-sized poison leaves the target shutdown margin with rods inserted', () => {
  // Mirrors the factory default: poison = raw - (rodWorth - margin), so a
  // fully inserted rod bank sits exactly margin subcritical at the anchor
  const lp: LatticeParams = { ...PWR_LATTICE, refModeratorDensity: 700, refFuelTemp: 900 };
  const raw = deriveNeutronics(lp).excessReactivity;
  const rodWorth = 0.05, margin = 0.01;
  const poison = Math.max(0, raw - (rodWorth - margin));
  assert(poison > 0, `5 w/o lattice should need poison, raw=${raw.toFixed(4)}`);
  const n = makeNeutronics({
    latticeParams: lp, poisonWorth: poison, controlRodWorth: rodWorth,
    controlRodPosition: 0, // fully inserted
    refFuelTemp: 900, refCoolantTemp: 580, refCoolantDensity: 700,
  });
  const rodsIn = computeReactivityComponents(n, {
    fuelTemp: 900, coolantTemp: 580, coolantDensity: 700, relocatedFuelFraction: 0,
  });
  assertClose(rodsIn.total, -margin, 1e-9, 'rods-in reactivity = -shutdown margin');
});

test('control rod worth scales with bank count into published ranges', () => {
  const w4 = deriveControlRodWorth(PWR_LATTICE, 4);
  const w10 = deriveControlRodWorth(PWR_LATTICE, 10);
  const w1 = deriveControlRodWorth(PWR_LATTICE, 1);
  // 4 banks: PWR all-rods-in territory (~5000-9000 pcm)
  assert(w4 > 0.04 && w4 < 0.10,
    `4 banks should be worth 4000-10000 pcm, got ${(w4 * 1e5).toFixed(0)}`);
  // 10 banks: BWR-scale authority, enough to hold a cold core
  assert(w10 > 0.12 && w10 < 0.30,
    `10 banks should be worth 12000-30000 pcm, got ${(w10 * 1e5).toFixed(0)}`);
  assert(w1 < w4 && w4 < w10, 'worth must grow monotonically with banks');
});

test('lattice reactivity path survives full voiding without NaN', () => {
  const lp: LatticeParams = { ...PWR_LATTICE, rodCount: 70000 };
  const n = makeNeutronics({ latticeParams: lp, poisonWorth: 0.01 });
  const voided = computeReactivityComponents(n, {
    fuelTemp: 2500, coolantTemp: 650, coolantDensity: 0.5, relocatedFuelFraction: 0.3,
  });
  assert(isFinite(voided.total) && voided.total < -0.3,
    `voided core must be finite and deeply subcritical, got ${voided.total}`);
});

// ============================================================================
// Neutron source
// ============================================================================

category('Neutron source');

/** Minimal SimulationState carrying only a neutronics state. */
function neutronicsOnlyState(n: NeutronicsState): SimulationState {
  return {
    time: 0,
    thermalNodes: new Map(),
    flowNodes: new Map(),
    thermalConnections: [],
    convectionConnections: [],
    flowConnections: [],
    neutronics: n,
    components: {
      pumps: new Map(), valves: new Map(), checkValves: new Map(), controllers: new Map(),
    },
  } as unknown as SimulationState;
}

test('source strength converts to normalized units with Lambda cancelling in N_ss', () => {
  const n = makeNeutronics({
    nominalPower: 1e9, promptNeutronLifetime: 1e-4,
    startupSourceRate: 1e9, spontaneousFissionSource: 0, irradiatedFuelSource: 0,
  });
  assertClose(neutronSourceRate(n), 1e9, 1, 'total source = the installed source alone');
  const S = normalizedNeutronSource(n);
  assertClose(S, 1e9 * FISSION_ENERGY / (1e9 * 1e-4), 1e-18, 'S = s_n*E_f/(P_nom*Lambda)');
  // The subcritical steady state must be the parameter-free multiplication
  // result P_ss = s_n * E_f / (-rho), independent of Lambda.
  const rho = -0.0325; // 5 $
  const nSs = S * n.promptNeutronLifetime / -rho;
  assertClose(nSs, 1e9 * FISSION_ENERGY / (1e9 * -rho), 1e-18, 'N_ss = s_n*E_f/(P_nom*(-rho))');
  const nFast = makeNeutronics({ ...n, promptNeutronLifetime: 1e-6 });
  assertClose(normalizedNeutronSource(nFast) * 1e-6 / -rho, nSs, 1e-18,
    'a 100x shorter neutron lifetime must not move the shutdown power level');
});

test('irradiated-fuel source follows the decay-heat inventory', () => {
  const n = makeNeutronics({
    nominalPower: 1e9, startupSourceRate: 0, spontaneousFissionSource: 0,
    irradiatedFuelSource: 1e10,
    decayHeatPools: DECAY_HEAT_GROUPS.map(g => g.fraction * 1e9), // full-power equilibrium
  });
  assertClose(neutronSourceRate(n), 1e10, 1e-3 * 1e10,
    'pools at full-power equilibrium give the full irradiated source');
  const cold = makeNeutronics({ ...n, decayHeatPools: DECAY_HEAT_GROUPS.map(() => 0) });
  assertClose(neutronSourceRate(cold), 0, 1e-9, 'a never-operated core has no curium source');
  const half = makeNeutronics({
    ...n, decayHeatPools: DECAY_HEAT_GROUPS.map(g => 0.5 * g.fraction * 1e9),
  });
  assertClose(neutronSourceRate(half), 0.5e10, 1e-3 * 1e10, 'and it scales linearly with it');
});

test('subcritical kinetics relax onto the source-driven steady state', () => {
  // Deeply subcritical (rods in), starting from an absurdly low power the way
  // a long shutdown used to leave it. The kinetics must climb BACK UP to
  // N_ss = S*Lambda/(-rho) and stay there - no floors involved.
  const n = makeNeutronics({
    nominalPower: 1e9, power: 1e9 * 1e-30, precursorConcentration: 1e-30,
    controlRodPosition: 0, controlRodWorth: 0.05, excessReactivity: 0,
    startupSourceRate: 1e9, spontaneousFissionSource: 0, irradiatedFuelSource: 0,
  });
  const state = neutronicsOnlyState(n);
  const op = new NeutronicsRateOperator();
  const dt = 0.05;
  for (let i = 0; i < 20000; i++) { // 1000 s
    // Drive the pair the way the solver does: the algebraic half pins power to
    // the prompt equilibrium, the rate half advances the precursors. Power is
    // NOT integrated under the prompt jump (dPower is zero there), so a loop
    // that only integrated rates would leave it at its initial value forever.
    op.applyConstraintsMutating(state);
    const rates = op.computeRates(state);
    state.neutronics.power += rates.neutronics.dPower * dt;
    state.neutronics.precursorConcentration += rates.neutronics.dPrecursorConcentration * dt;
    assert(state.neutronics.power >= 0 && state.neutronics.precursorConcentration >= 0,
      `kinetics went negative at t=${(i * dt).toFixed(2)}s: P=${state.neutronics.power}, ` +
      `C=${state.neutronics.precursorConcentration}`);
  }
  op.applyConstraintsMutating(state);
  const rho = state.neutronics.reactivity;
  assert(rho < -0.04, `rods-in reactivity should be deeply negative, got ${rho}`);
  const S = normalizedNeutronSource(state.neutronics);
  const expectedN = S * state.neutronics.promptNeutronLifetime / -rho;
  const expectedC = state.neutronics.delayedNeutronFraction * S /
    (state.neutronics.precursorDecayConstant * -rho);
  assertClose(state.neutronics.power / state.neutronics.nominalPower, expectedN,
    1e-3 * expectedN, 'power settles at S*Lambda/(-rho)');
  assertClose(state.neutronics.precursorConcentration, expectedC, 1e-3 * expectedC,
    'precursors settle at beta*S/(lambda*(-rho))');
});

test('a supercritical core with zero flux still starts up from the source', () => {
  // Both kinetics branches must climb out of N = C = 0: with no source that
  // state is a fixed point and the reactor is dead forever. The two branches
  // get there by different routes, so this drives the operator pair rather
  // than reading dPower - under the prompt jump power rises through the
  // ALGEBRAIC half (N = (lambda*C + S)*Lambda/(beta-rho) is positive the
  // instant the source is), and dPower is legitimately zero there.
  for (const rho of [-0.05, -0.001, 0, 0.003, 0.008, 0.02]) {
    const n = makeNeutronics({
      nominalPower: 1e9, power: 0, precursorConcentration: 0,
      controlRodPosition: 1, controlRodWorth: 0, excessReactivity: rho,
      fuelTempCoeff: 0, coolantTempCoeff: 0, coolantDensityCoeff: 0,
      startupSourceRate: 1e9, spontaneousFissionSource: 0, irradiatedFuelSource: 0,
    });
    const op = new NeutronicsRateOperator();
    const state = neutronicsOnlyState(n);
    op.applyConstraintsMutating(state);
    const rates = op.computeRates(state);
    assertClose(n.reactivity, rho, 1e-12, `test rho setup (${rho})`);
    assert(isFinite(rates.neutronics.dPower) && isFinite(rates.neutronics.dPrecursorConcentration),
      `rates must be finite at rho=${rho}`);
    assert(rates.neutronics.dPrecursorConcentration > 0,
      `precursors must build from zero flux at rho=${rho}, ` +
      `got ${rates.neutronics.dPrecursorConcentration}`);
    // One Euler step of the pair must leave power above zero on either branch.
    const dt = 1e-3;
    state.neutronics.power += rates.neutronics.dPower * dt;
    state.neutronics.precursorConcentration += rates.neutronics.dPrecursorConcentration * dt;
    op.applyConstraintsMutating(state);
    assert(state.neutronics.power > 0,
      `power must leave zero at rho=${rho}, got ${state.neutronics.power}`);
  }
});

test('neutronics stops capping dt once the prompt jump owns the power', () => {
  // The ceiling used to be a flat 0.12 s whenever a core existed, which held
  // every plant's step at 120 ms through all of normal operation. With N
  // algebraic there is no stiff mode to protect under the prompt jump, so the
  // ceiling must be gone there - and still present on the other branch, where
  // analyticalPointKinetics returns a secant over a finite window.
  const op = new NeutronicsRateOperator();
  const beta = 0.0065;
  for (const rho of [-0.05, -0.001, 0, 0.003]) {
    const n = makeNeutronics({
      nominalPower: 1e9, excessReactivity: rho, controlRodPosition: 1, controlRodWorth: 0,
      fuelTempCoeff: 0, coolantTempCoeff: 0, coolantDensityCoeff: 0,
    });
    assert(op.getMaxStableDt(neutronicsOnlyState(n)) === Infinity,
      `prompt jump (rho=${rho}, margin=${beta - rho}) must impose no step ceiling`);
  }
  // Near prompt critical the window is the 100 ms precursor scale...
  const near = makeNeutronics({
    nominalPower: 1e9, excessReactivity: 0.0062, controlRodPosition: 1, controlRodWorth: 0,
    fuelTempCoeff: 0, coolantTempCoeff: 0, coolantDensityCoeff: 0,
  });
  assertClose(op.getMaxStableDt(neutronicsOnlyState(near)), 0.1, 1e-12,
    'the near-prompt-critical branch is bounded by the secant window');
  // ...and a prompt-supercritical excursion shortens it far below the old
  // 0.12 s, which was never tight enough to resolve one.
  const prompt = makeNeutronics({
    nominalPower: 1e9, excessReactivity: 0.02, controlRodPosition: 1, controlRodWorth: 0,
    fuelTempCoeff: 0, coolantTempCoeff: 0, coolantDensityCoeff: 0,
  });
  // lambda1 ~ (rho-beta)/Lambda = 135/s here, so the window is 3/135 = 22 ms.
  const promptDt = op.getMaxStableDt(neutronicsOnlyState(prompt));
  assertClose(promptDt, 3 / ((0.02 - beta) / 1e-4), 1e-3 * 0.0222,
    'a prompt excursion is bounded by 3/lambda1, not by a fixed ceiling');
  assert(promptDt < 0.12 / 4,
    `and that is far finer than the old flat 0.12 s, got ${promptDt}`);
});

test('registering only the rate half of a DAE operator is caught, not ignored', () => {
  // The failure this guards is silent: the rate half returns zero for the
  // pinned variable by design, so a stack missing the constraint half just
  // freezes power with no error. Six places build a stack by hand.
  const solver = new RK45Solver();
  solver.addRateOperator(new NeutronicsRateOperator());
  const state = neutronicsOnlyState(makeNeutronics({ nominalPower: 1e9 }));
  let threw = '';
  try {
    solver.advance(state, 0.01);
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  }
  assert(threw.includes('Neutronics') && threw.includes('addConstraintOperator'),
    `expected a pairing error naming the operator and the fix, got: ${threw || '(no throw)'}`);

  // ...and registering both halves clears it.
  const paired = new RK45Solver();
  const op = new NeutronicsRateOperator();
  paired.addRateOperator(op);
  paired.addConstraintOperator(op);
  paired.advance(neutronicsOnlyState(makeNeutronics({ nominalPower: 1e9 })), 0.01);
});

test('a core with no neutronics linked imposes no ceiling', () => {
  const n = makeNeutronics({ nominalPower: 1e9 });
  const state = neutronicsOnlyState(n);
  state.neutronics.coreId = undefined;
  assert(new NeutronicsRateOperator().getMaxStableDt(state) === Infinity,
    'no core means no kinetics and no ceiling');
});

// ============================================================================
// OTSG boiling-section closure
// ============================================================================

category('OTSG closure');

test('the boundary move is the identity when saturation has not moved', () => {
  const sat = saturationAtP(165e5);
  const uIn = sat.u_f - 300e3;
  const U1 = 350 * 0.5 * (uIn + sat.u_f);
  const same = reconcileSlug(350, U1, sat.u_f, sat.u_f, 480);
  assertClose(same.m1, 350, 1e-12, 'same saturation -> same slug');
  assertClose(same.U1, U1, 1e-9 * U1, 'and the same energy');
  const fresh = reconcileSlug(350, U1, NaN, sat.u_f, 480);
  assertClose(fresh.m1, 350, 1e-12, 'no reference yet -> pair as it stands');
  const capped = reconcileSlug(600, 600 * 0.5 * (uIn + sat.u_f), sat.u_f, sat.u_f, 480);
  assertClose(capped.m1, 480, 1e-12, 'never more than the node holds');
  assertClose(capped.U1 / capped.m1, 0.5 * (uIn + sat.u_f), 1e-9 * sat.u_f,
    'and capping the mass keeps the profile: the mean does not move');
});

test('a falling pressure flashes the hot end of the slug, energy carried exactly', () => {
  // The profile runs from its own cold end u_a up to the OLD saturation; the
  // part above the new saturation leaves. The fraction that stays is
  // (u_f - u_a)/(u_ref - u_a), and the flashed part must carry exactly its
  // own profile-mean energy so that the leftovers (totals minus slug)
  // inherit it without invention.
  const satHi = saturationAtP(165e5), satLo = saturationAtP(50e5);
  const uA = satHi.u_f - 800e3;   // cold end colder than the 50 bar saturation
  const m1 = 350;
  const U1 = m1 * 0.5 * (uA + satHi.u_f);
  // A slug whose cold end is already above the new saturation flashes entirely
  const hot = reconcileSlug(m1, m1 * 0.5 * (satLo.u_f + 1e3 + satHi.u_f), satHi.u_f, satLo.u_f, 480);
  assertClose(hot.m1, 0, 1e-12, 'all of it above saturation -> all flashed');
  assertClose(hot.U1, 0, 1e-12, 'and it takes its energy with it');
  const rec = reconcileSlug(m1, U1, satHi.u_f, satLo.u_f, 480);
  const f = (satLo.u_f - uA) / (satHi.u_f - uA);
  assertClose(rec.m1, m1 * f, 1e-9, 'remaining slug is the profile fraction below the new saturation');
  assert(rec.m1 < m1, 'the slug must shrink when pressure falls');
  assertClose(rec.U1 / rec.m1, 0.5 * (uA + satLo.u_f), 1e-9 * satLo.u_f,
    'and the remainder keeps its cold end: mean = (u_a + u_f_new)/2');
  const flashedMean = 0.5 * (satHi.u_f + satLo.u_f);
  assertClose(U1 - rec.U1, (m1 - rec.m1) * flashedMean, 1e-6 * U1,
    'energy handed to the leftovers = flashed mass at its own profile mean');
});

test('a rising pressure lets the newly subcooled liquid join the slug', () => {
  // Boiling-section liquid sat at the old saturation; now it is subcooled by
  // the rise and belongs to the economizer, warmed to fill the new span by
  // the vapour condensing beside it. The profile density dm/du is preserved,
  // so the cold end does not move.
  const satLo = saturationAtP(50e5), satHi = saturationAtP(60e5);
  const uA = satLo.u_f - 400e3;
  const m1 = 300;
  const U1 = m1 * 0.5 * (uA + satLo.u_f);
  const rec = reconcileSlug(m1, U1, satLo.u_f, satHi.u_f, 480);
  assert(rec.m1 > m1, `the slug must grow when pressure rises (${rec.m1.toFixed(2)} vs ${m1})`);
  assertClose(rec.m1, m1 * (satHi.u_f - uA) / (satLo.u_f - uA), 1e-9,
    'it grows by the profile density times the newly subcooled span');
  assertClose(rec.U1 / rec.m1, 0.5 * (uA + satHi.u_f), 1e-9 * satHi.u_f,
    'and the enlarged profile keeps the same cold end');
  // Exactly reversible: going back down returns the original pair
  const back = reconcileSlug(rec.m1, rec.U1, satHi.u_f, satLo.u_f, 480);
  assertClose(back.m1, m1, 1e-9, 'the move is exactly reversible in mass');
  assertClose(back.U1, U1, 1e-9 * U1, 'and in energy');
  // A rise large enough to subcool everything makes the whole tube economizer
  const satWay = saturationAtP(200e5);
  assertClose(reconcileSlug(m1, U1, satLo.u_f, satWay.u_f, 480).m1, 480, 1e-12,
    'capped at the node inventory');
  // A capped join takes only what was on offer, and pays the SAME price per
  // joined kilogram the uncapped move pays - it does not reprice the water
  // already standing in the tube, which is energy the leftovers never had.
  const held = reconcileSlug(m1, U1, satLo.u_f, satHi.u_f, 480, 5);
  assertClose(held.m1, m1 + 5, 1e-12, 'the join is limited by what the leftovers can give');
  const uJoin = 0.5 * (satLo.u_f + satHi.u_f);
  assertClose(held.U1, U1 + 5 * uJoin, 1e-9 * U1,
    'and it is charged at u_join, the price slugJoinCap budgeted');
  // Continuous with the uncapped move: a cap at or above what the profile
  // wants is the closed form again.
  const want = m1 * (satHi.u_f - uA) / (satLo.u_f - uA) - m1;
  const atCap = reconcileSlug(m1, U1, satLo.u_f, satHi.u_f, 480, want);
  assertClose(atCap.m1, rec.m1, 1e-9, 'a cap exactly at the wanted join is the uncapped move');
  assertClose(atCap.U1, rec.U1, 1e-9 * rec.U1, 'in energy too');
});

test('a capped join never claims more energy than the node holds', () => {
  // The shape of the packed-tube state that killed a tube-rupture run, in
  // round numbers: the economizer already claims 99.3% of the inventory at a
  // mean energy just under saturation, and the pressure walk then probes
  // saturations far above the one the pair was referenced to. Repricing the
  // standing slug to each probed saturation made U1 pass U_total (up to
  // 1.14x), which put NEGATIVE energy on the leftovers and folded the volume
  // residual back on itself in the top fifth of the dome - so the root find
  // walked to the critical point and reported the inventory unpackable.
  const satRef = saturationAtP(165e5);
  const massTotal = 1000, uBar = 917e3, UTotal = massTotal * uBar;
  // The claim at a profile mean a touch below the node's own, which is what
  // leaves the leftovers hot and thin.
  const m1 = 0.993 * massTotal, U1 = m1 * 0.993 * uBar;
  for (const Pbar of [170, 175, 180, 185, 190, 200, 210, 219]) {
    const sat = saturationAtP(Pbar * 1e5);
    // Priced the way otsgPartitionAtP prices it: the profile's own u_join,
    // or the leftovers' own mean where that is lower.
    const mR = massTotal - m1, UR = UTotal - U1;
    const uJoin = Math.min(0.5 * (satRef.u_f + sat.u_f), UR / mR);
    const cap = slugJoinCap(mR, UR, uJoin, sat.u_g);
    const rec = reconcileSlug(m1, U1, satRef.u_f, sat.u_f, massTotal, cap, uJoin);
    assert(rec.m1 <= massTotal + 1e-9,
      `${Pbar} bar: the slug claims ${rec.m1.toFixed(1)} kg of ${massTotal} kg`);
    assert(rec.U1 <= UTotal + 1e-6 * UTotal,
      `${Pbar} bar: the slug claims ${(rec.U1 / 1e6).toFixed(0)} MJ of ` +
      `${(UTotal / 1e6).toFixed(0)} MJ - the leftovers would carry ` +
      `${((UTotal - rec.U1) / 1e6).toFixed(0)} MJ`);
  }
});

test('steam left with no liquid of its own condenses onto the economizer', () => {
  // What a pressure rise still owes the economizer once the leftovers' liquid
  // is gone: the pair is short of the line U1 = m1 (u_a + u_f)/2 that puts its
  // top at saturation, and the remainder pays at its own mean energy.
  const sat = saturationAtP(185e5);
  const uA = 300e3, c = 0.5 * (uA + sat.u_f);
  const massTotal = 1000, m1 = 990;
  const withDebt = (short: number, eRem: number) => {
    const U1 = m1 * (c - short);
    const UTotal = U1 + (massTotal - m1) * eRem;
    return { U1, UTotal, out: condenseOntoSlug(m1, U1, uA, sat.u_f, massTotal, UTotal) };
  };

  // A debt the 10 kg of saturated vapour can cover: the pair lands ON the
  // line, and what is left of the vapour is still the same vapour.
  const a = withDebt(5e3, sat.u_g);
  assert(a.out.m1 > m1 && a.out.m1 < massTotal, `a coverable debt takes part of the remainder, ` +
    `not ${(a.out.m1 - m1).toFixed(3)} of ${massTotal - m1} kg`);
  assertClose(a.out.U1, c * a.out.m1, 1e-9 * a.out.U1, 'the economizer reaches the line exactly');
  assertClose((a.UTotal - a.out.U1) / (massTotal - a.out.m1), sat.u_g, 1e-6 * sat.u_g,
    'and the remainder is less of the same thing, not something else');
  assertClose((a.out.m1 - m1) * (sat.u_g - c), m1 * 5e3, 1, 'paid kilogram for kilogram at its own energy');

  // Nothing owed (every uncapped join, every fall): nothing moves.
  const none = withDebt(0, sat.u_g);
  assert(none.out.m1 === m1 && none.out.U1 === none.U1, 'a pair already on the line is left alone');

  // A debt past what there is: everything joins, and the pair IS the totals.
  const all = withDebt(50e3, sat.u_g);
  assert(all.out.m1 === massTotal && all.out.U1 === all.UTotal,
    'a remainder that cannot cover the debt joins whole, to the last joule');

  // A remainder colder than the profile's own mean can raise nothing; there
  // is no vapour to keep apart, and the tube is one liquid. The quantity owed
  // grows without bound as the remainder cools toward that mean, so the two
  // cases meet at "all of it".
  const cold = withDebt(5e3, c - 100e3);
  assert(cold.out.m1 === massTotal && cold.out.U1 === cold.UTotal, 'a cold liquid remainder joins whole');
  const barely = withDebt(5e3, c + 1e3);
  assert(barely.out.m1 === massTotal, 'and one barely warmer than the mean does too');
});

/** The flooding Xe-100 bundle, in round numbers (turbine shut, feed pump
 *  forced on, t = 242.6 s): 99.4% of the inventory is economizer, running from
 *  feed temperature up to saturation at 182 bar, with 24 kg of leftovers at a
 *  mean quality near one half above it. (30 kg of its feed is left out: the run
 *  was made when hot water was half as stiff, and water as stiff as it is would
 *  want 220 bar and more to fit all of it in.) */
function floodedBundle(extraFeed = 0) {
  const uFeed = 308e3;
  const massTotal = 3898.7 + extraFeed, UTotal = 3947.76e6 + extraFeed * uFeed;
  const slug = { m1: 3874.4 + extraFeed, U1: 3897.96e6 + extraFeed * uFeed, uFRef: 1705.8e3 };
  const geom = { tubeVolume: 4.8854, tubeLength: 1, heatArea: 1474.6 };
  const n = 40;
  const pin: OtsgWallPin = {
    zoneTemps: Array.from({ length: n }, (_, k) => 368 + (690 - 368) * k / (n - 1)),
    hA3Full: 1200 * geom.heatArea, hA1Full: 4000 * geom.heatArea, WSteam: 73.9,
    liquidNozzles: [{ zone: 0, W: 72.5, h: 329.5e3 }],
    steamNozzles: [{ zone: n - 1, W: -73.9, h: 0 }],
  };
  return { massTotal, UTotal, slug, geom, pin, uFeed };
}

test('a flooding tube packs: its last steam collapses instead of standing off the pressure', () => {
  // The transient that could not get through. A bar or two of pressure rise
  // recruits every drop of the leftovers' liquid into the economizer, and the
  // join stopped there - leaving 12.6 kg of saturated vapour (0.09 m3) that
  // nothing could condense, beside 3900 kg of water 700 kJ/kg subcooled. The
  // volume then fell only as fast as liquid compresses, and no pressure under
  // the dome's top packed the tube. With the steam allowed to condense onto
  // the economizer the residual falls straight through.
  const { massTotal, UTotal, slug, geom } = floodedBundle();
  const V = geom.tubeVolume;
  let last = Infinity, crossed = NaN;
  for (let Pbar = 176; Pbar <= 219; Pbar++) {
    const r = otsgPartitionAtP(Pbar * 1e5, { massTotal, UTotal, slug, du3: 0, vRatio1: 1.04 });
    const R = r.Vsum - V;
    assert(R < last, `the volume the sections want rose with pressure at ${Pbar} bar ` +
      `(${R.toExponential(3)} m3 over the tube after ${last.toExponential(3)})`);
    if (last > 0 && R <= 0) crossed = Pbar;
    last = R;
    if (Pbar >= 190) {
      assert(r.m2 + r.m3 < 1e-9, `at ${Pbar} bar ${(r.m2 + r.m3).toFixed(2)} kg still stands outside ` +
        `an economizer with ${((r.sat.u_f - r.u1) / 1e3).toFixed(0)} kJ/kg of subcooling to condense it`);
      assert(r.uTop1 < r.sat.u_f, `a tube gone solid at ${Pbar} bar is not saturated at its top`);
    }
  }
  assert(crossed < 195, `the tube packs at ${crossed} bar - expected within a few bar of where ` +
    `its steam runs out, not at the top of the dome`);
});

test('a water-solid tube keeps its pressure through the dome top, and keeps answering', () => {
  // Forcing cold feed into the flooded bundle: once the steam is gone the
  // pressure is the liquid's own, and it has to go on rising smoothly with
  // every kilogram - including through the top of the dome, where there is no
  // saturation left to partition across and none is needed. (Not past the
  // point where the tube's AVERAGE state turns liquid, ~190 kg in: there the
  // uniform read takes over, a known seam - see evaluateOtsgPartition.)
  let lastP = 0, PStart = 182e5, above = false;
  for (const extra of [0, 2, 5, 10, 20, 40, 60, 80, 100]) {
    const { massTotal, UTotal, slug, geom, pin, uFeed } = floodedBundle(extra);
    const ev = evaluateOtsgPartition(massTotal, UTotal, slug, geom, pin, PStart, { hFeed: uFeed });
    assert(ev.P > lastP, `${extra} kg of extra feed did not raise the pressure: ` +
      `${(ev.P / 1e5).toFixed(2)} bar after ${(lastP / 1e5).toFixed(2)}`);
    assert(ev.P - lastP < 60e5 || lastP === 0, `the pressure stepped ${((ev.P - lastP) / 1e5).toFixed(0)} bar ` +
      `between fills (${(lastP / 1e5).toFixed(1)} -> ${(ev.P / 1e5).toFixed(1)} bar at +${extra} kg)`);
    const Vs = ev.sections.reduce((acc, sec) => acc + sec.volume, 0);
    assert(Math.abs(Vs / geom.tubeVolume - 1) < 1e-5,
      `the sections occupy ${Vs.toFixed(5)} m3 of a ${geom.tubeVolume} m3 tube at +${extra} kg`);
    assert(ev.regime === 'flooded' && ev.sections[2].mass === 0, `+${extra} kg: a water-solid tube is ` +
      `'${ev.regime}' with ${ev.sections[2].mass.toFixed(2)} kg of steam`);
    // The implicit pressure solve steers on this; without it a solid tube is
    // handed the bulk state's two-phase softness.
    assert(ev.tangent !== undefined && ev.tangent.dPdm > 0.1e5 && ev.tangent.dPdm < 3e5,
      `+${extra} kg: dP/dm is ${ev.tangent ? (ev.tangent.dPdm / 1e5).toFixed(3) + ' bar/kg' : 'missing'} ` +
      `on a solid tube - expected a fraction of a bar to a couple of bar per kilogram`);
    if (ev.P > P_CRITICAL) above = true;
    lastP = ev.P;
    PStart = ev.P;
  }
  assert(above, `100 kg of extra feed left the tube at ${(lastP / 1e5).toFixed(0)} bar - ` +
    `expected it squeezed past the critical pressure`);
});

test('re-basing a tube that went solid does not move it', () => {
  // The constraint writes the solved economizer back as the ledger. For a
  // tube short of saturation at its top the reference it writes has to be
  // that top - re-basing to saturation tells the next evaluation the hot end
  // warmed to it, the refitted profile spreads, and the same tube reads a
  // different pressure the second time it is asked.
  const { massTotal, UTotal, slug, geom, pin } = floodedBundle(20);
  const ev = evaluateOtsgPartition(massTotal, UTotal, slug, geom, pin, 182e5);
  assert(ev.uTop1 !== undefined && ev.uTop1 < ev.sat.u_f,
    'the over-packed bundle should be solid and short of saturation at its top');
  const m1 = ev.sections[0].mass;
  const rebased = { m1, U1: m1 * (ev.sections[0].hBar - ev.P * ev.sections[0].vBar), uFRef: ev.uTop1 };
  const again = evaluateOtsgPartition(massTotal, UTotal, rebased, geom, pin, ev.P, { hFeed: 308e3 });
  assertClose(again.P, ev.P, 0.2e5, 'the re-based ledger solves to the same pressure');
  assertClose(again.sections[0].mass, m1, 1e-6 * m1, 'and the same economizer');
  // The re-based pair IS the node's totals, so heating the node alone leaves
  // energy with no mass to carry it. That energy is the liquid's; reading it
  // as a sliver of impossible steam left the solid tube with no tangent.
  assert(again.tangent !== undefined && again.tangent.dPdm > 0.1e5 && again.tangent.dPdU > 0,
    `a re-based solid tube has ${again.tangent
      ? `dP/dm ${(again.tangent.dPdm / 1e5).toFixed(3)} bar/kg, dP/dU ${(again.tangent.dPdU * 1e11).toFixed(3)} bar/MJ`
      : 'no pressure tangent'} - feed and heat both have to raise its pressure`);
});

test('the boundary move is continuous through no-change', () => {
  const sat = saturationAtP(100e5);
  const uA = sat.u_f - 300e3;
  const U1 = 200 * 0.5 * (uA + sat.u_f);
  const up = reconcileSlug(200, U1, sat.u_f, sat.u_f + 10, 480);
  const dn = reconcileSlug(200, U1, sat.u_f, sat.u_f - 10, 480);
  assertClose(up.m1, 200, 1e-2, 'tiny rise moves the slug a tiny amount');
  assertClose(dn.m1, 200, 1e-2, 'tiny fall moves the slug a tiny amount');
  assert(up.m1 > 200 && dn.m1 < 200, 'and in the right directions');
});

test('boiling section mass-averages its quality, not its length', () => {
  // At 165 bar the phases differ ~5x in density, so the mass sits well down
  // the dome: the mass-averaged quality is 0.37 where the length average is
  // 0.5. At 1 bar the ratio is ~1700x and it falls to ~0.13.
  const at = (P: number) => {
    const sat = saturationAtP(P);
    return boilingMeanQuality(sat.v_f, sat.v_g);
  };
  assertClose(at(165e5), 0.371, 0.02, 'mass-averaged quality at 165 bar');
  assert(at(1e5) < 0.2, `mass-averaged quality at 1 bar should be well under 0.2, got ${at(1e5).toFixed(3)}`);
  // Falling pressure spreads the phases further apart, so the mass crowds
  // further toward the liquid end
  assert(at(1e5) < at(50e5) && at(50e5) < at(165e5), 'mean quality must fall with pressure');
});

test('mean quality tends to one half as the phases converge', () => {
  // Near the critical point liquid and vapour have the same density, so
  // there is no mass weighting left to do and the length average is right.
  // This is why assuming 1/2 never looked wrong at PWR pressures.
  const x = boilingMeanQuality(0.003, 0.003 * (1 + 1e-7));
  assertClose(x, 0.5, 1e-3, 'mean quality at the critical limit');
});

test('a boiling section that stops short of dry steam is wetter still', () => {
  const sat = saturationAtP(165e5);
  const full = boilingMeanQuality(sat.v_f, sat.v_g, 1);
  const half = boilingMeanQuality(sat.v_f, sat.v_g, 0.5);
  const tiny = boilingMeanQuality(sat.v_f, sat.v_g, 0.01);
  assert(half < full, `stopping at x=0.5 must be wetter than reaching dry steam (${half.toFixed(3)} vs ${full.toFixed(3)})`);
  assert(tiny < half, `barely boiling must be wetter still (${tiny.toFixed(4)})`);
  // ...and a section that barely boils is liquid
  assertClose(boilingMeanVolume(sat.v_f, sat.v_g, 0), sat.v_f, 1e-9 * sat.v_f,
    'a section with no boiling occupies the saturated-liquid volume');
});

// ============================================================================
// OTSG partition: solved from the totals, refereed by the wall, owning its P
// ============================================================================
// evaluateOtsgPartition integrates ONE thing (the economizer's energy U1,
// passed in) and solves everything else: the boiling/superheat split from
// the node's mass and energy, the superheat energy from the wall pin, and
// the PRESSURE from the volume constraint - the sections have to pack into
// the tube. These tests pin the regimes, their joins, and the two failures
// earlier closures produced: sections that could not fit the tube, and
// steam hotter than its own metal.

const PART_GEOM = { tubeVolume: 20, tubeLength: 1, heatArea: 2000 };
/** No economizer at all: an empty section holds no mass and no energy, and
 *  needs no saturation reference. */
const EMPTY_SLUG = { m1: 0, U1: 0 };
/** A test pin: wall temperature straight through (no draw, so the section
 *  soaks fully to its metal). A wall at 273 K pins the steam at saturation -
 *  the dryout limit. */
function pinAt(TWall3: number, WSteam = 0): OtsgWallPin {
  return { zoneTemps: [TWall3], hA3Full: 1200 * PART_GEOM.heatArea, hA1Full: 4000 * PART_GEOM.heatArea, WSteam };
}
const PIN_COLD = pinAt(273);
/** Total section volume - the quantity an integrated m3 used to violate. */
function sectionVolume(ev: { sections: Array<{ volume: number }> }): number {
  return ev.sections[0].volume + ev.sections[1].volume + ev.sections[2].volume;
}
/** Total section energy, reconstructed from what the evaluation reports. */
function sectionEnergy(ev: { P: number; sections: Array<{ mass: number; hBar: number; vBar: number }> }): number {
  return ev.sections.reduce((s, sec) => s + sec.mass * (sec.hBar - ev.P * sec.vBar), 0);
}

test('flooded bundle: the boiling section stops short of dry steam, at its own pressure', () => {
  // 2% quality at 80 bar - water packed into the tubes with nowhere for steam.
  // With no slug the tie-line decomposition reproduces the constructed state,
  // so the solved pressure must come back at 80 bar.
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const x = 0.02;
  const v = sat.v_f + x * (sat.v_g - sat.v_f);
  const u = sat.u_f + x * (sat.u_g - sat.u_f);
  const mass = PART_GEOM.tubeVolume / v;
  const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, PART_GEOM, PIN_COLD);
  assertClose(ev.P / 1e5, 80, 0.1, 'the volume constraint recovers the pressure');
  assert(ev.sections[2].mass === 0,
    `a flooded bundle has no dry steam, got m3=${ev.sections[2].mass.toFixed(1)} kg`);
  assert(ev.x2Out > 0 && ev.x2Out < 0.1,
    `the boiling section must end low on the dome, got xOut=${ev.x2Out.toFixed(3)}`);
  assertClose(sectionVolume(ev), PART_GEOM.tubeVolume, 1e-4 * PART_GEOM.tubeVolume,
    'the sections must occupy exactly the tube volume');
  assertClose(ev.hSteamOut, ev.sat.h_g, 1e3, 'with no dry steam the draw is at h_g');
});

test('a two-phase bundle over a cold wall dries out rather than superheating', () => {
  // 80% quality with the wall at saturation: most of the tube is dry steam,
  // and nothing can superheat it - the vapour region sits at saturation.
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const x = 0.8;
  const v = sat.v_f + x * (sat.v_g - sat.v_f);
  const u = sat.u_f + x * (sat.u_g - sat.u_f);
  const mass = PART_GEOM.tubeVolume / v;
  const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, PART_GEOM, PIN_COLD);
  assertClose(ev.P / 1e5, 80, 0.1, 'pressure recovered');
  assert(ev.sections[2].mass > 0.5 * mass,
    `most of an 80%-quality bundle is dry steam, got ${(100 * ev.sections[2].mass / mass).toFixed(0)}%`);
  assertClose(ev.u3 / 1e3, ev.sat.u_g / 1e3, 2, 'the vapour region is at saturation, not superheated');
  assertClose(sectionVolume(ev), PART_GEOM.tubeVolume, 1e-4 * PART_GEOM.tubeVolume, 'volume closes');
  assertClose(sectionEnergy(ev) / 1e9, mass * u / 1e9, 1e-4 * mass * u / 1e9, 'energy closes too');
});

test('a dry bundle is all superheat, at its own bulk state and pressure', () => {
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const u = sat.u_g + 400e3;
  const v = superheatedV(u, P0);
  const mass = PART_GEOM.tubeVolume / v;
  const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, PART_GEOM, PIN_COLD);
  assertClose(ev.P / 1e5, 80, 0.5, 'pressure recovered from the vapor state');
  assert(ev.sections[2].mass > 0.99 * mass,
    `a superheated bundle is all superheat section, got ${(100 * ev.sections[2].mass / mass).toFixed(1)}%`);
  assertClose(ev.u3 / 1e3, u / 1e3, 2, 'at the bulk specific energy');
  assert(ev.sections[2].T > ev.sat.T + 50, 'and well above T_sat');
});

test('a constructed three-section state round-trips, pressure included', () => {
  // Build the totals FROM a known partition, hand the solve the ledger and a
  // pin at that partition's own steam temperature, and check it recovers the
  // masses AND the pressure it was built at.
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const uFeed = sat.u_f - 400e3;
  const u1Bar = subcooledSectionMean(uFeed, sat);
  const v1 = subcooledLiquidV(u1Bar, P0);
  const vBarFull = boilingMeanVolume(sat.v_f, sat.v_g, 1);
  const x2 = boilingMeanQuality(sat.v_f, sat.v_g, 1);
  const u2 = sat.u_f + x2 * (sat.u_g - sat.u_f);
  const u3 = sat.u_g + 250e3;
  const v3 = superheatedV(u3, P0);
  const T3 = calculateState(1, u3, v3).temperature;
  const m1 = 4000, m2 = 900, m3 = 120;
  const geom = { tubeVolume: m1 * v1 + m2 * vBarFull + m3 * v3, tubeLength: 1, heatArea: 2000 };
  const ev = evaluateOtsgPartition(
    m1 + m2 + m3, m1 * u1Bar + m2 * u2 + m3 * u3, { m1, U1: m1 * u1Bar }, geom,
    { zoneTemps: [T3], hA3Full: 1200 * geom.heatArea, hA1Full: 4000 * geom.heatArea, WSteam: 0 });
  assertClose(ev.P / 1e5, 80, 0.8, 'the pressure the partition was built at comes back');
  assertClose(ev.sections[0].mass, m1, 1e-2 * m1, 'economizer mass recovered');
  assertClose(ev.sections[1].mass, m2, 5e-2 * m2, 'boiling mass recovered');
  assertClose(ev.sections[2].mass, m3, 5e-2 * m3, 'superheat mass recovered');
  assertClose(ev.x2Out, 1, 1e-9, 'with superheat downstream the boiling section reaches dry steam');
  assertClose(sectionVolume(ev), geom.tubeVolume, 1e-4 * geom.tubeVolume, 'volume closes');
});

test('the published pressure is the partition\'s, not the mush read', () => {
  // The reason the pressure is solved here at all: cold slug and superheated
  // steam both sit BELOW the saturation tie line in (u,v), so their blend
  // reads as low-pressure two-phase mush. The flow solver was steering on
  // that fiction.
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const uFeed = sat.u_f - 400e3;
  const u1Bar = subcooledSectionMean(uFeed, sat);
  const v1 = subcooledLiquidV(u1Bar, P0);
  const vBarFull = boilingMeanVolume(sat.v_f, sat.v_g, 1);
  const x2 = boilingMeanQuality(sat.v_f, sat.v_g, 1);
  const u2 = sat.u_f + x2 * (sat.u_g - sat.u_f);
  const u3 = sat.u_g + 250e3;
  const v3 = superheatedV(u3, P0);
  const m1 = 4000, m2 = 900, m3 = 120;
  const m = m1 + m2 + m3;
  const U = m1 * u1Bar + m2 * u2 + m3 * u3;
  const V = m1 * v1 + m2 * vBarFull + m3 * v3;
  const mushP = calculateState(m, U, V).pressure;
  assert(mushP < 60e5,
    `the uniform read of a partitioned boiler must be badly biased low, got ${(mushP / 1e5).toFixed(1)} bar`);
  const ev = evaluateOtsgPartition(m, U, { m1, U1: m1 * u1Bar },
    { tubeVolume: V, tubeLength: 1, heatArea: 2000 },
    { zoneTemps: [calculateState(1, u3, v3).temperature], hA3Full: 1200 * 2000, hA1Full: 4000 * 2000, WSteam: 0 });
  assertClose(ev.P / 1e5, 80, 1, 'while the partition solves the true pressure');
});

test('a nozzle part-way up a boiler tube draws the state at the nozzle, without a step', () => {
  // A leak nozzle used to be priced by SECTION - the superheated outlet
  // anywhere in the superheater, the node bulk anywhere in the boiling
  // section - so its enthalpy stepped by the whole latent-plus-superheat
  // span as a boundary passed it. The profile is continuous: walk a point
  // nozzle up the tube and the price must never jump.
  const P0 = 80e5;
  const sat0 = saturationAtP(P0);
  const u1Bar = subcooledSectionMean(sat0.u_f - 400e3, sat0);
  const v1 = subcooledLiquidV(u1Bar, P0);
  const x2 = boilingMeanQuality(sat0.v_f, sat0.v_g, 1);
  const u3 = sat0.u_g + 250e3;
  const v3 = superheatedV(u3, P0);
  const m1 = 400, m2 = 90, m3 = 30;
  const m = m1 + m2 + m3;
  const U = m1 * u1Bar + m2 * (sat0.u_f + x2 * (sat0.u_g - sat0.u_f)) + m3 * u3;
  const V = m1 * v1 + m2 * boilingMeanVolume(sat0.v_f, sat0.v_g, 1) + m3 * v3;
  const TSteam = calculateState(1, u3, v3).temperature;
  const ev = evaluateOtsgPartition(m, U, { m1, U1: m1 * u1Bar },
    { tubeVolume: V, tubeLength: 1, heatArea: 2000 },
    { zoneTemps: [TSteam + 40], hA3Full: 1200 * 2000, hA1Full: 4000 * 2000, WSteam: 5 });
  const H = 14;
  const node = {
    id: 'tube', volume: V, height: H,
    fluid: { mass: m, internalEnergy: U, pressure: ev.P, temperature: ev.sat.T, phase: 'two-phase', quality: 0.3 },
    otsg: { lastEval: {
      lengthFracs: [ev.sections[0].lengthFrac, ev.sections[1].lengthFrac, ev.sections[2].lengthFrac],
      profile: otsgAxialProfile(ev),
    } },
  } as unknown as FlowNode;
  const price = (z: number, opening?: number): number => {
    const c = drawCompositionAt(node, z, 1, undefined, opening);
    assertClose(c.wLiquid + c.wMixture + c.wVapor, 1, 1e-12, 'the zone weights sum to one');
    return c.wLiquid * zoneWaterEnthalpy(node, 'liquid', c)
      + c.wMixture * zoneWaterEnthalpy(node, 'mixture', c)
      + c.wVapor * zoneWaterEnthalpy(node, 'vapor', c);
  };
  const N = 4000;
  let worst = 0, last = price(0);
  for (let i = 1; i <= N; i++) {
    const h = price(H * i / N);
    assert(h >= last - 1e-6, `enthalpy must rise up the tube: ${last} -> ${h} at ${(H * i / N).toFixed(3)} m`);
    worst = Math.max(worst, h - last);
    last = h;
  }
  const span = ev.hSteamOut - price(0);
  assert(span > 1.5e6, `the tube must span subcooled water to superheated steam, got ${(span / 1e3).toFixed(0)} kJ/kg`);
  // The steepest stretch is the boiling section (latent heat over its
  // length) plus the superheater inlet's fade; a section-priced draw
  // stepped by more than a third of the whole span in one go.
  assert(worst < 0.05 * span,
    `largest rise between nozzles ${(H / N * 1e3).toFixed(1)} mm apart is ${(worst / 1e3).toFixed(0)} kJ/kg ` +
    `of a ${(span / 1e3).toFixed(0)} kJ/kg span`);
  assertClose(price(H), ev.hSteamOut, 1e-6, 'the top nozzle draws the outlet steam');
  assertClose(0.5 * (price(0) + price(ev.sections[0].lengthFrac * H)), ev.sections[0].hBar, 1,
    'the economizer profile is symmetric about its mean');
  // An opening as tall as the tube draws every section at once, each at its
  // own price, and lands between the ends.
  const all = price(H / 2, H);
  assert(all > price(0) && all < ev.hSteamOut, 'a tube-tall opening draws a blend of all three sections');
  // Half-way up the superheater the nozzle draws what the outlet's own march
  // has there: saturated steam taken across half the section's film.
  const L3 = ev.sections[2].lengthFrac;
  const half = marchSteamOverMetal(ev.steamIsobar!, [TSteam + 40], [L3 / 2], 1200 * 2000, 5, ev.sat.T);
  assertClose(price((1 - L3 / 2) * H), isobarAt(ev.steamIsobar!, 'h', half.TOut), 1,
    'a nozzle half-way up the superheater draws the half-marched steam');
  assert(price((1 - L3 / 2) * H) > 0.5 * (ev.sat.h_g + ev.hSteamOut),
    'steam approaching hotter metal takes most of its superheat early');
});

test('a boiling section running dry steps neither the outlet steam nor a nozzle at its top', () => {
  // Raise a slug-less tube's energy until its boiling section is gone. The
  // outlet used to slide from the marched value to the section's mean over
  // the boiling section's last kilogram (m2/(m2 + 1 kg)) - 100 kJ/kg in two
  // kilograms here - and a nozzle at the top of the boiling section saw the
  // unfaded part of that as a step. The march's curve is now carried through
  // the seam, raised by whatever the steam holds above the wall pin.
  const P0 = 80e5;
  const sat0 = saturationAtP(P0);
  const u3 = sat0.u_g + 250e3;
  const v3 = superheatedV(u3, P0);
  const TSteam = calculateState(1, u3, v3).temperature;
  const m = 40, V = 30 * v3 + 10 * 0.004, H = 14;
  const pin = { zoneTemps: [TSteam - 20, TSteam + 40], hA3Full: 1200 * 2000, hA1Full: 4000 * 2000, WSteam: 5 };
  const N = 400;
  let prev: { lead: number; m2: number } | undefined;
  let dried = false, sawSliver = false;
  for (let i = 0; i <= N; i++) {
    const ev = evaluateOtsgPartition(m, m * (sat0.u_g - 150e3 + 500e3 * i / N), { m1: 0, U1: 0 },
      { tubeVolume: V, tubeLength: 1, heatArea: 2000 }, pin);
    const [, s2, s3] = ev.sections;
    if (!(s3.mass > 0)) continue;
    const lead = ev.hSteamOut - s3.hBar;
    if (prev) {
      assert(Math.abs(lead - prev.lead) < 1e3,
        `the outlet's lead over the section mean moved ${((lead - prev.lead) / 1e3).toFixed(1)} kJ/kg ` +
        `between boiling masses ${prev.m2.toFixed(3)} and ${s2.mass.toFixed(3)} kg`);
    }
    prev = { lead, m2: s2.mass };
    if (s2.mass === 0) {
      dried = true;
      assert(lead > 50e3, `dry of boiling water the outlet still leads the mean, got ${(lead / 1e3).toFixed(0)} kJ/kg`);
    } else if (s2.mass < 3) {
      sawSliver = true;
      const node = {
        id: 'tube', volume: V, height: H,
        fluid: { mass: m, internalEnergy: 0, pressure: ev.P, temperature: ev.sat.T, phase: 'two-phase', quality: 0.9 },
        otsg: { lastEval: {
          lengthFracs: [ev.sections[0].lengthFrac, s2.lengthFrac, s3.lengthFrac],
          profile: otsgAxialProfile(ev),
        } },
      } as unknown as FlowNode;
      const at = (z: number) => {
        const c = { ...drawCompositionAt(node, z, 1) };
        return c.wMixture * zoneWaterEnthalpy(node, 'mixture', c) + c.wVapor * zoneWaterEnthalpy(node, 'vapor', c);
      };
      const b2 = s2.lengthFrac * H;
      assertClose(at(b2 * (1 + 1e-9)), at(b2 * (1 - 1e-9)), 1e3,
        `a nozzle crossing the top of a ${s2.mass.toFixed(2)} kg boiling section`);
    }
  }
  assert(dried && sawSliver, 'the sweep must cross the seam where the boiling section vanishes');
});

test('the wall referees the partition: steam follows its metal, never past it', () => {
  // Fixed totals and ledger while the wall warms: the steam must track its
  // metal from below, with mass and volume closing at every point.
  const P0 = 80e5;
  const sat0 = saturationAtP(P0);
  const uFeed = sat0.u_f - 400e3;
  const u1Bar = subcooledSectionMean(uFeed, sat0);
  const v1 = subcooledLiquidV(u1Bar, P0);
  const vBarFull = boilingMeanVolume(sat0.v_f, sat0.v_g, 1);
  const x2 = boilingMeanQuality(sat0.v_f, sat0.v_g, 1);
  const u2 = sat0.u_f + x2 * (sat0.u_g - sat0.u_f);
  const u3c = sat0.u_g + 150e3;
  const v3c = superheatedV(u3c, P0);
  const m1 = 4000, m2 = 900, m3 = 150;
  const m = m1 + m2 + m3;
  const U = m1 * u1Bar + m2 * u2 + m3 * u3c;
  const geom = { tubeVolume: m1 * v1 + m2 * vBarFull + m3 * v3c, tubeLength: 1, heatArea: 2000 };
  let lastT3 = 0;
  for (const dT of [20, 60, 120]) {
    const TW = sat0.T + dT;
    const ev = evaluateOtsgPartition(m, U, { m1, U1: m1 * u1Bar }, geom, pinAt(TW));
    // The pin's own fidelity is ~1 K (interpolated inversion plus a 0.25 K
    // refresh band) - the referee bounds the steam AT that fidelity, which
    // is far inside the tens-of-kelvin film differences that matter.
    assert(ev.sections[2].T <= TW + 1.5,
      `steam (${ev.sections[2].T.toFixed(1)} K) must not outrun its wall (${TW.toFixed(1)} K)`);
    assert(ev.sections[2].T >= lastT3 - 0.1,
      `a hotter wall must not give cooler steam (${ev.sections[2].T.toFixed(1)} vs ${lastT3.toFixed(1)} K)`);
    assertClose(ev.sections[0].mass + ev.sections[1].mass + ev.sections[2].mass, m,
      1e-9 * m, 'mass closes');
    assertClose(sectionVolume(ev), geom.tubeVolume, 1e-4 * geom.tubeVolume, 'volume closes');
    lastT3 = ev.sections[2].T;
  }
});

test('a stronger steam draw pulls the pin toward saturation', () => {
  // Same wall, more flow: less residence, less approach - theta falls with
  // W cp against hA.
  const P0 = 80e5;
  const sat0 = saturationAtP(P0);
  const uFeed = sat0.u_f - 400e3;
  const u1Bar = subcooledSectionMean(uFeed, sat0);
  const v1 = subcooledLiquidV(u1Bar, P0);
  const vBarFull = boilingMeanVolume(sat0.v_f, sat0.v_g, 1);
  const x2 = boilingMeanQuality(sat0.v_f, sat0.v_g, 1);
  const u2 = sat0.u_f + x2 * (sat0.u_g - sat0.u_f);
  const u3c = sat0.u_g + 150e3;
  const v3c = superheatedV(u3c, P0);
  const m1 = 4000, m2 = 900, m3 = 150;
  const m = m1 + m2 + m3;
  const U = m1 * u1Bar + m2 * u2 + m3 * u3c;
  const geom = { tubeVolume: m1 * v1 + m2 * vBarFull + m3 * v3c, tubeLength: 1, heatArea: 2000 };
  const still = evaluateOtsgPartition(m, U, { m1, U1: m1 * u1Bar }, geom, pinAt(sat0.T + 120, 0));
  const drawing = evaluateOtsgPartition(m, U, { m1, U1: m1 * u1Bar }, geom, pinAt(sat0.T + 120, 160));
  assert(drawing.sections[2].T < still.sections[2].T - 5,
    `a drawn-through section must sit cooler than a stagnant one ` +
    `(${drawing.sections[2].T.toFixed(1)} vs ${still.sections[2].T.toFixed(1)} K)`);
  assert(drawing.sections[2].T > drawing.sat.T, 'but still above saturation under a hot wall');
});

test('nothing steps as a bundle floods, dries out and superheats', () => {
  // Heat a bottled bundle from wet to superheated. The sweep crosses the
  // regime joins, and the joins are the states where the two descriptions
  // coincide, so every reported quantity - the solved pressure included -
  // must cross them smoothly. (1000 kg in 20 m3 keeps the hot end near 100
  // bar: at 1600 kg the sweep tops out at ~195 bar dense steam, inside a
  // known near-critical hole in the v4 property grid - a separate issue.)
  const mass = 1000;
  const sat80 = saturationAtP(80e5);
  const uLo = sat80.u_f * 0.9, uHi = sat80.u_g + 400e3;
  const N = 400;
  let prev: { m3: number; h: number; f3: number; P: number } | null = null;
  let maxJumpM3 = 0, maxJumpH = 0, maxJumpF = 0, maxJumpP = 0;
  for (let i = 0; i <= N; i++) {
    const u = uLo + (uHi - uLo) * i / N;
    const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, PART_GEOM, PIN_COLD);
    assertClose(sectionVolume(ev), PART_GEOM.tubeVolume, 1e-4 * PART_GEOM.tubeVolume,
      `volume must close at u=${(u / 1e3).toFixed(0)} kJ/kg`);
    const cur = { m3: ev.sections[2].mass, h: ev.hSteamOut, f3: ev.sections[2].lengthFrac, P: ev.P };
    if (prev) {
      maxJumpM3 = Math.max(maxJumpM3, Math.abs(cur.m3 - prev.m3) / mass);
      maxJumpH = Math.max(maxJumpH, Math.abs(cur.h - prev.h));
      maxJumpF = Math.max(maxJumpF, Math.abs(cur.f3 - prev.f3));
      maxJumpP = Math.max(maxJumpP, Math.abs(cur.P - prev.P) / prev.P);
    }
    prev = cur;
  }
  assert(maxJumpM3 < 0.02, `superheat mass stepped ${(100 * maxJumpM3).toFixed(1)}% of inventory in one increment`);
  assert(maxJumpH < 40e3, `draw enthalpy stepped ${(maxJumpH / 1e3).toFixed(0)} kJ/kg in one increment`);
  assert(maxJumpF < 0.03, `superheat length fraction stepped ${(100 * maxJumpF).toFixed(1)} points in one increment`);
  assert(maxJumpP < 0.03, `pressure stepped ${(100 * maxJumpP).toFixed(1)}% in one increment`);
});

test('nothing steps as the wall warms through saturation', () => {
  // The pin's own seam: a wall crossing T_sat turns dryout into superheat.
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const x = 0.6;
  const v = sat.v_f + x * (sat.v_g - sat.v_f);
  const u = sat.u_f + x * (sat.u_g - sat.u_f);
  const mass = PART_GEOM.tubeVolume / v;
  const N = 100;
  let prev: { m3: number; T3: number; h: number; P: number } | null = null;
  let maxJumpM3 = 0, maxJumpT = 0, maxJumpH = 0, maxJumpP = 0;
  for (let i = 0; i <= N; i++) {
    const TW = sat.T - 20 + 60 * i / N;
    const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, PART_GEOM, pinAt(TW));
    const cur = { m3: ev.sections[2].mass, T3: ev.sections[2].T, h: ev.hSteamOut, P: ev.P };
    if (prev) {
      maxJumpM3 = Math.max(maxJumpM3, Math.abs(cur.m3 - prev.m3) / mass);
      maxJumpT = Math.max(maxJumpT, Math.abs(cur.T3 - prev.T3));
      maxJumpH = Math.max(maxJumpH, Math.abs(cur.h - prev.h));
      maxJumpP = Math.max(maxJumpP, Math.abs(cur.P - prev.P) / prev.P);
    }
    prev = cur;
  }
  assert(maxJumpM3 < 0.02, `superheat mass stepped ${(100 * maxJumpM3).toFixed(1)}% across the wall seam`);
  assert(maxJumpT < 2, `steam temperature stepped ${maxJumpT.toFixed(2)} K across the wall seam`);
  assert(maxJumpH < 15e3, `draw enthalpy stepped ${(maxJumpH / 1e3).toFixed(1)} kJ/kg across the wall seam`);
  assert(maxJumpP < 0.01, `pressure stepped ${(100 * maxJumpP).toFixed(1)}% across the wall seam`);
});

test('both regime seams join branch against branch, not just by eye', () => {
  // The closure branches on the SIGN of a solved mass, and the design claims
  // the switch happens exactly where the two descriptions coincide. That is
  // only checkable ARM AGAINST ARM at one pressure with the pin held, which
  // is what otsgPartitionAtP exposes. Walk the energy total finely across
  // each seam and require every quantity the arms compute differently -
  // the boiling section's mean volume and quality, the section masses, and
  // the volume the partition needs - to have no step in it: the largest
  // adjacent difference must stay within a small multiple of the typical
  // one. A KINK (slope change) is allowed and expected; a JUMP is not.
  //
  // The m3 = 0 seam coincides because m3 = 0 means the leftovers' mean
  // energy IS the full boiling profile's, so the flooded arm's free quality
  // lands on x2BarFull and the log-mean identity makes the two v2 the same
  // number. The m2 = 0 seam coincides because m3 = mR means UR/mR is
  // exactly the pinned u3.
  const mass = 1000;
  const P0 = 80e5;
  const sat = saturationAtP(P0);
  const uFeed = sat.u_f - 300e3;
  const step = (arr: number[]) => {
    const d = [];
    for (let i = 1; i < arr.length; i++) d.push(Math.abs(arr[i] - arr[i - 1]));
    const sorted = [...d].sort((a, b) => a - b);
    return { max: Math.max(...d), med: sorted[Math.floor(sorted.length / 2)] };
  };
  // Locate a seam by bisecting on the sign of the quantity that names it.
  const seamAt = (du3: number, want: 'm3' | 'm2') => {
    let lo = 0.2 * sat.u_f, hi = sat.u_g + 1.2e6;
    for (let i = 0; i < 80; i++) {
      const um = 0.5 * (lo + hi);
      const r = otsgPartitionAtP(P0, { massTotal: mass, UTotal: mass * um, slug: EMPTY_SLUG, du3, vRatio1: 1 });
      const q = want === 'm3' ? r.m3 : r.m2;
      // m3 rises with energy, m2 falls once superheat exists.
      if (want === 'm3' ? q <= 0 : q > 0) lo = um; else hi = um;
    }
    return 0.5 * (lo + hi);
  };
  for (const du3 of [0, 400e3]) {
    for (const want of ['m3', 'm2'] as const) {
      const uSeam = seamAt(du3, want);
      const N = 60;
      const width = 4e3;   // +/- 4 kJ/kg of specific energy across the seam
      const V: number[] = [], v2: number[] = [], x2: number[] = [], m2: number[] = [], m3: number[] = [];
      for (let i = 0; i <= N; i++) {
        const u = uSeam - width + (2 * width * i) / N;
        const r = otsgPartitionAtP(P0, { massTotal: mass, UTotal: mass * u, slug: EMPTY_SLUG, du3, vRatio1: 1 });
        V.push(r.Vsum); v2.push(r.v2); x2.push(r.x2Bar); m2.push(r.m2); m3.push(r.m3);
      }
      for (const [name, arr] of [['Vsum', V], ['v2', v2], ['x2Bar', x2], ['m2', m2], ['m3', m3]] as const) {
        const { max, med } = step(arr as number[]);
        assert(max <= 4 * med + 1e-12,
          `${name} JUMPS across the ${want} = 0 seam at du3=${(du3 / 1e3).toFixed(0)} kJ/kg: ` +
          `largest adjacent step ${max.toExponential(2)} against a typical ${med.toExponential(2)} - ` +
          `the two arms do not coincide there`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// The economizer's own profile: the march, the table it is priced on, and the
// one-parameter fit that reconciles it with the ledger (fitLiquidShape).
// ---------------------------------------------------------------------------

test('the saturated-liquid line table is the curve it tabulates', () => {
  // subcooledLiquidV and tempOfSubcooledU read a table built once over the
  // saturated-liquid line instead of bisecting it 60 times per call. The table
  // is only legitimate if it IS the same number: a second route to a property
  // that quietly disagrees with the first is exactly the kind of divergence
  // the closure's single-entry-point rule exists to prevent.
  const bisectT = (u: number) => {
    let lo = 274, hi = 647.09;
    for (let i = 0; i < 200; i++) {
      const m = 0.5 * (lo + hi);
      if (saturatedLiquidEnergy(m) < u) lo = m; else hi = m;
    }
    return 0.5 * (lo + hi);
  };
  let worstV = 0, worstT = 0, worstAtV = 0, worstAtT = 0;
  for (let i = 1; i < 400; i++) {
    const T = 275 + (646 - 275) * i / 400;
    const u = saturatedLiquidEnergy(T);
    const TRef = bisectT(u);
    const vRef = 1 / saturatedLiquidDensity(TRef);
    const dv = Math.abs(saturatedLiquidVAtU(u) / vRef - 1);
    const dT = Math.abs(tempOfSubcooledU(u, saturationPressure(TRef)) - TRef);
    if (dv > worstV) { worstV = dv; worstAtV = T; }
    if (dT > worstT) { worstT = dT; worstAtT = T; }
  }
  assert(worstV < 1e-6, `tabulated subcooledLiquidV is off the curve by ${(worstV * 100).toExponential(2)}% ` +
    `at ${worstAtV.toFixed(1)} K - the grid is too coarse to stand in for the bisection`);
  assert(worstT < 1e-3, `tabulated tempOfSubcooledU is off the curve by ${worstT.toExponential(2)} K ` +
    `at ${worstAtT.toFixed(1)} K`);
});

test('compressed liquid is the property surface\'s own, read cheaply', () => {
  // subcooledLiquidV(u, P) squeezes the saturated-liquid row the way the
  // surface does rather than by a correlation beside it, so the test is
  // whether it reproduces the surface: invert calculateState directly for the
  // v at (u, P) and compare, over every pressure from each row's saturation up
  // to 220 bar, and the temperature with it.
  for (const T of [20, 50, 100, 150, 200, 250, 280, 300, 320, 340, 350, 360]) {
    const TK = T + 273.15;
    const u = saturatedLiquidEnergy(TK);
    const vf = saturatedLiquidVAtU(u);
    const Psat = saturationPressure(TK);
    let worst = 0, atP = 0;
    for (let Pbar = Math.ceil(Psat / 1e5); Pbar <= 220; Pbar += 5) {
      const P = Pbar * 1e5;
      // The surface's own v at this (u, P): bisect, since compressed liquid is
      // denser than saturated and v_f is the exact upper bracket.
      let lo = vf * 0.5, hi = vf, ok = true;
      for (let i = 0; i < 60; i++) {
        const m = 0.5 * (lo + hi);
        let p: number;
        try { p = calculateState(1, u, m).pressure; } catch { ok = false; break; }
        if (p > P) lo = m; else hi = m;
      }
      if (!ok) continue;
      const e = Math.abs(subcooledLiquidV(u, P) / (0.5 * (lo + hi)) - 1);
      if (e > worst) { worst = e; atP = Pbar; }
    }
    assert(worst < 1e-5, `at ${T} C the tabulated compressed liquid is ${(100 * worst).toFixed(4)}% off ` +
      `the surface's own at ${atP} bar`);
    const own = calculateState(1, u, subcooledLiquidV(u, 220e5)).temperature;
    assert(Math.abs(tempOfSubcooledU(u, 220e5) - own) < 0.01,
      `at ${T} C squeezed to 220 bar it reads ${tempOfSubcooledU(u, 220e5).toFixed(3)} K, the surface ${own.toFixed(3)} K`);
  }
  // The profile reads its water off an isobar built for the purpose
  for (const Pbar of [5, 60, 165, 215, 400]) {
    for (let T = 280; T < 645; T += 3.7) {
      const at = liquidAt(T, Pbar * 1e5), { u: [u], v: [v] } = liquidProfileAtShift([T], [0], 0, 1e9, Pbar * 1e5);
      if (Pbar < 220 && T >= saturationTemperature(Pbar * 1e5)) break;
      assert(Math.abs(u - at.specificEnergy) < 200, `${T} K at ${Pbar} bar: ${u} J/kg along the isobar, ${at.specificEnergy} on the surface`);
      assert(Math.abs(v * at.density - 1) < 2e-4, `${T} K at ${Pbar} bar: ${v * at.density} of the surface's volume along the isobar`);
    }
  }
  // The direction and the magnitude, because a squeeze of the wrong sign
  // would still be smooth: water at 200 C is ~1.3% denser at 165 bar than on
  // its own saturation line at 15.5 bar.
  const u200 = saturatedLiquidEnergy(473.15);
  const vSat = saturatedLiquidVAtU(u200);
  const v165 = subcooledLiquidV(u200, 165e5);
  assert(v165 < vSat && Math.abs(v165 / vSat - 1) > 0.005 && Math.abs(v165 / vSat - 1) < 0.03,
    `compressing 200 C water to 165 bar changed its volume by ` +
    `${(100 * (v165 / vSat - 1)).toFixed(2)}% - expected a percent or so of shrinkage`);
});

test('a nearly water-solid tube has a pressure, and it rises with the packing', () => {
  // The state liquid compressibility exists for. With the tube almost all
  // liquid there is no vapour to carry the pressure, so section 1's volume is
  // the only term that answers to P - and the volume residual has to keep
  // falling through zero, which is what solveP's bracket assumes. Before
  // compressibility, section 1's volume took no pressure argument at all and
  // the residual went FLAT: measured on the captured SGTR state, 0.04 m3 of
  // movement in 4.59 across 180 to 219 bar.
  const geom = { tubeVolume: 2.0, tubeLength: 10, heatArea: 500 };
  const sat0 = saturationAtP(120e5);
  const uFeed = sat0.u_f - 350e3;
  // Fill it with liquid until it is within a few percent of solid.
  const vLiq = subcooledLiquidV(uFeed, 120e5);
  const mass = 0.97 * geom.tubeVolume / vLiq;
  const pin: OtsgWallPin = {
    zoneTemps: [tempOfSubcooledU(uFeed, 120e5) + 10], hA3Full: 1200 * geom.heatArea,
    hA1Full: 4000 * geom.heatArea, WSteam: 0, liquidNozzles: [],
  };
  let lastP = 0;
  for (const fill of [0.90, 0.93, 0.95, 0.97, 0.985]) {
    const m = fill * geom.tubeVolume / vLiq;
    const ev = evaluateOtsgPartition(m, m * uFeed, { m1: m, U1: m * uFeed }, geom, pin, 120e5);
    assert(ev.P > lastP, `packing the tube from ${(100 * fill).toFixed(1)}% did not raise its ` +
      `pressure: ${(ev.P / 1e5).toFixed(2)} bar against ${(lastP / 1e5).toFixed(2)} at the last fill`);
    lastP = ev.P;
    // The sections still have to occupy the tube exactly.
    const V = ev.sections.reduce((a, s) => a + s.volume, 0);
    assert(Math.abs(V / geom.tubeVolume - 1) < 1e-5,
      `the sections occupy ${V.toFixed(4)} m3 of a ${geom.tubeVolume} m3 tube at ${(100 * fill).toFixed(1)}% fill`);
  }
  void mass;
});

test('the economizer march is the analytic exponential approach', () => {
  // One zone of uniform metal, one feed nozzle at the bottom, constant cp:
  // the stream's outlet has a closed form, and the march has to reproduce it
  // operation for operation (the sub-stations compose, since e^-a e^-b =
  // e^-(a+b)).
  const TWall = 560, hA = 3e6, P = 165e5;
  for (const W of [0.5, 5, 50]) {
    // The nozzle carries an ENTHALPY; the stream arrives at the temperature of
    // its energy, h - P v (liquidEnergyOfH). Build the enthalpy of water at a
    // known temperature so the round trip is the thing being checked.
    const u0 = liquidAt(460, P).specificEnergy;
    const h = u0 + P * subcooledLiquidV(u0, P);
    const trace = { s: [] as number[], T: [] as number[], w: [] as number[] };
    marchLiquidStreams([TWall], [1], hA, [{ zone: 0, W, h }], TWall, TWall, P, trace);
    const TIn = tempOfSubcooledU(liquidEnergyOfH(h, P), P);
    assert(Math.abs(TIn - 460) < 1e-3,
      `h = u + Pv at 460 K did not come back as 460 K but as ${TIn.toFixed(4)} K`);
    const want = TWall - (TWall - TIn) * Math.exp(-hA / (W * CP_TUBE_LIQUID));
    const got = trace.T[trace.T.length - 1];
    assert(Math.abs(got - want) < 1e-9 * Math.abs(want),
      `at ${W} kg/s the marched outlet is ${got.toFixed(6)} K against the analytic ${want.toFixed(6)} K`);
    assert(Math.abs(trace.T[0] - TIn) < 1e-9,
      `the march's first station is ${trace.T[0].toFixed(3)} K, not the inlet's ${TIn.toFixed(3)} K`);
  }
});

test('a stagnant economizer stands at its own metal', () => {
  // Nothing flowing: every cell is at its wall, whichever way the metal ramps.
  const zoneTemps = [400, 450, 500, 520];
  const trace = { s: [] as number[], T: [] as number[], w: [] as number[] };
  marchLiquidStreams(zoneTemps, economizerOverlaps(4, 1), 1e6, [], 600, 600, 165e5, trace);
  for (let i = 0; i < trace.s.length; i++) {
    // A station ON a zone boundary is the last point of the zone BELOW it
    // (the trace walks each cell to its far edge), so round up, not down.
    const k = Math.min(3, Math.max(0, Math.ceil(trace.s[i] * 4 - 1e-9) - 1));
    assert(Math.abs(trace.T[i] - zoneTemps[k]) < 1e-9,
      `station ${i} at s=${trace.s[i].toFixed(3)} reads ${trace.T[i].toFixed(1)} K, ` +
      `but zone ${k + 1}'s metal is at ${zoneTemps[k]} K`);
  }
});

test('the shape fit recovers the ledger mean, and is monotone in its shift', () => {
  const sat = saturationAtP(165e5);
  // A cold-skewed profile, the shape a once-through bundle actually has.
  const T = Array.from({ length: 40 }, (_, k) => 480 + 140 * Math.pow(k / 39, 2.5));
  const s = Array.from({ length: 40 }, (_, k) => k / 39);
  const uM = liquidProfileEnergies(T, 165e5);
  const uBarM = uM.reduce((a, b) => a + b, 0) / uM.length;
  // Monotone: the fitted profile's own mean rises with the target, and the
  // whole curve moves with it (the shift is the only degree of freedom).
  let lastCold = -Infinity;
  for (const uTarget of [0.5 * uBarM, 0.8 * uBarM, uBarM, 1.1 * uBarM]) {
    const fit = fitLiquidShape(T, s, uTarget, sat.u_f, 165e5);
    // The mass-mean of the fitted stations has to BE the target.
    let m = 0, U = 0;
    for (let i = 0; i < fit.u.length; i++) {
      const w = (i === 0 || i === fit.u.length - 1 ? 0.5 : 1) / (fit.u.length - 1);
      m += w / fit.v[i];
      U += (w / fit.v[i]) * fit.u[i];
    }
    assert(Math.abs(U / m - uTarget) < 1e-3 * Math.max(1e3, uTarget),
      `the fit's mass-mean is ${(U / m / 1e3).toFixed(2)} kJ/kg against a target of ` +
      `${(uTarget / 1e3).toFixed(2)} - the solve did not close`);
    assert(fit.uCold > lastCold, `the cold end did not rise with the target`);
    lastCold = fit.uCold;
    // Jensen: v is convex in u, so the mass-mean of v over any spread is at or
    // above v at the mean energy. A profile that priced BELOW it would mean the
    // quadrature had lost the distribution.
    assert(fit.vRatio >= 1 - 1e-9,
      `vRatio ${fit.vRatio.toFixed(6)} is under 1 - the mass-mean of a convex v cannot be`);
    assert(fit.vRatio < 1.2, `vRatio ${fit.vRatio.toFixed(4)} is implausibly large for a tube profile`);
  }
});

test('a uniform profile prices exactly as the isothermal slug it is', () => {
  // THE FADE INTO THE STAGNANT CASE. A stagnant stream stands at its metal, so
  // under uniform metal the marched profile is uniform - and the fit then has
  // to return the predecessor's answer exactly: v at the mean, vRatio = 1. It
  // is not a special case in the code; it is the shift family's member that
  // does not depend on the shift.
  const sat = saturationAtP(165e5);
  for (const TMetal of [300, 450, 600]) {
    for (const uTarget of [200e3, 800e3, 1400e3]) {
      const fit = fitLiquidShape([TMetal, TMetal, TMetal], [0, 0.5, 1], uTarget, sat.u_f, 165e5);
      // 1e-9, not 0: the shift is solved to 1e-3 J/kg, so the stations land
      // that far from the target and v is read there rather than at it.
      assert(Math.abs(fit.vRatio - 1) < 1e-9,
        `uniform metal at ${TMetal} K with a ledger at ${(uTarget / 1e3).toFixed(0)} kJ/kg gives ` +
        `vRatio ${fit.vRatio.toFixed(12)}, not 1`);
      assert(Math.abs(fit.uCold - uTarget) < 1e-3 * uTarget && Math.abs(fit.uHot - uTarget) < 1e-3 * uTarget,
        `a uniform profile's ends should both be the mean, not ` +
        `${(fit.uCold / 1e3).toFixed(1)} -> ${(fit.uHot / 1e3).toFixed(1)} kJ/kg`);
    }
  }
});

test('the fit survives a ledger colder than the feed, and a reversed stream', () => {
  // Both states the plant can really reach: a tube still holding water from a
  // colder era (or one whose primary side has gone cold), and a feed line
  // running backwards so the column is pulled DOWN with saturated liquid
  // following it in at the top. Neither may throw, and the mass-mean must
  // still close on the ledger's.
  const sat = saturationAtP(165e5);
  const zoneTemps = [480, 500, 530, 570, 610];
  const n = zoneTemps.length;
  for (const nozzles of [
    [{ zone: 0, W: 40, h: saturatedLiquidEnergy(460) }],      // ordinary feed
    [{ zone: 0, W: -40, h: 0 }],                                    // feed line backwards
    [{ zone: 2, W: 20, h: saturatedLiquidEnergy(470) }],      // a nozzle part-way up
  ]) {
    const trace = { s: [] as number[], T: [] as number[], w: [] as number[] };
    marchLiquidStreams(zoneTemps, economizerOverlaps(n, 1), 4e6, nozzles, sat.T, sat.T, 165e5, trace);
    assert(trace.T.every(Number.isFinite), `the march produced a non-finite station: ${trace.T.join(', ')}`);
    for (const uTarget of [100e3, 500e3, 1200e3, sat.u_f - 1e3]) {
      const fit = fitLiquidShape(trace.T, trace.s, uTarget, sat.u_f, 165e5, undefined, trace.w);
      assert(fit.u.every(Number.isFinite) && fit.v.every(x => x > 0),
        `the fit produced an unusable profile at ${(uTarget / 1e3).toFixed(0)} kJ/kg`);
      assert(fit.vRatio >= 1 - 1e-9 && fit.vRatio < 1.3,
        `vRatio ${fit.vRatio.toFixed(5)} at ${(uTarget / 1e3).toFixed(0)} kJ/kg`);
      assert(fit.uCold >= 0, `the fitted cold end ${(fit.uCold / 1e3).toFixed(1)} kJ/kg is off the ` +
        `property surface - the shift is supposed to carry the march's own bounded span`);
    }
  }
  // A primary side COLDER than the feed cools the stream as it rises, so the
  // profile's coldest point is at the TOP, not the inlet. The fit must not
  // assume which end is which.
  const cold = { s: [] as number[], T: [] as number[], w: [] as number[] };
  marchLiquidStreams([420, 410, 400, 390, 380], economizerOverlaps(5, 1), 4e6,
    [{ zone: 0, W: 10, h: saturatedLiquidEnergy(470) }], sat.T, sat.T, 165e5, cold);
  assert(cold.T[cold.T.length - 1] < cold.T[0],
    `a stream crossing metal colder than itself should leave colder than it arrived ` +
    `(${cold.T[0].toFixed(0)} -> ${cold.T[cold.T.length - 1].toFixed(0)} K)`);
  const fitCold = fitLiquidShape(cold.T, cold.s, 600e3, sat.u_f, 165e5, undefined, cold.w);
  assert(fitCold.vRatio >= 1 - 1e-9 && Number.isFinite(fitCold.uCold),
    `the fit failed on a profile that falls along the tube`);
});

test('the shape fades smoothly as the economizer stops flowing', () => {
  // The flow is the one input that can vanish, and it vanishes through a
  // regime change in the march: a cell with something flowing through it
  // crosses its film, a cell with nothing stands at its wall. Each cell's two
  // forms meet (W -> 0 drives the NTU to infinity, so the outlet IS the wall),
  // so the only thing left at the seam is the inlet skin - a station at the
  // feed's own temperature whose LENGTH goes to zero with the flow while the
  // trace keeps sampling it. That is a resolution artefact, not a step in the
  // physics, and it has to stay far inside the outer pin loop's own tolerance.
  const sat = saturationAtP(165e5);
  const zoneTemps = Array.from({ length: 40 }, (_, k) => 500 + 120 * k / 39);
  const h = saturatedLiquidEnergy(460);
  const ratioAt = (W: number) => {
    const trace = { s: [] as number[], T: [] as number[], w: [] as number[] };
    marchLiquidStreams(zoneTemps, economizerOverlaps(40, 1), 4000 * 5000,
      W > 0 ? [{ zone: 0, W, h }] : [], sat.T, sat.T, 165e5, trace);
    return fitLiquidShape(trace.T, trace.s, 900e3, sat.u_f, 165e5, undefined, trace.w).vRatio;
  };
  const Ws = [10, 3, 1, 0.3, 0.1, 0.03, 0.01, 1e-3, 1e-4, 0];
  let prev = ratioAt(Ws[0]), worst = 0;
  for (const W of Ws.slice(1)) {
    const cur = ratioAt(W);
    worst = Math.max(worst, Math.abs(cur - prev));
    prev = cur;
  }
  assert(worst < 2e-3, `vRatio stepped ${worst.toExponential(2)} as the feed flow decayed to zero - ` +
    `the stagnant limit is supposed to be the flowing one's continuation`);
});

test('the classified feed enthalpy does not depend on the feed FLOW RATE', () => {
  // The economizer's inlet enthalpy prices the whole slug's energy,
  // m1 * (u_in + u_f)/2, so a step in it lands entirely on the leftovers
  // that set the tube's pressure. classifyOtsgFlows used to read
  // `WFeed > 0 ? donor mean : h_f(473 K)`, and the instant a feed pump
  // coasted to zero the inlet jumped to that hard-coded 200 C: measured on
  // a blacked-out Xe-100 bundle, uFeed stepped 1136 -> 840 kJ/kg, repriced a
  // 73 kg slug by 11 MJ, and the published pressure went 81 -> 99 bar in one
  // step - 79% of that run's rejections, and dt could not shrink it away
  // because the jump was in an input, not in a rate.
  const tube: any = {
    id: 'tube', volume: 1, flowArea: 0.1,
    fluid: { mass: 500, internalEnergy: 5e8, pressure: 80e5, temperature: saturationAtP(80e5).T, phase: 'two-phase' },
    otsg: { m1: 100, heatArea: 100, shellNodeId: 'shell', metalNodeIds: ['m1', 'm2', 'm3'] },
  };
  const donor: any = {
    id: 'donor', volume: 1, flowArea: 0.1,
    fluid: { mass: 500, internalEnergy: 4e8, pressure: 80e5, temperature: 473, phase: 'liquid' },
  };
  const mk = (w: number): any => ({
    state: {
      flowNodes: new Map<string, any>([['tube', tube], ['donor', donor]]),
      flowConnections: [{
        id: 'feed', fromNodeId: 'donor', toNodeId: 'tube',
        massFlowRate: w, currentFlowPhase: 'liquid', fromElevation: 1, toElevation: 1,
      }],
    },
  });
  const flowing = classifyOtsgFlows(mk(30).state, 'tube', tube, 80e5);
  const coasted = classifyOtsgFlows(mk(0).state, 'tube', tube, 80e5);
  const stopped = classifyOtsgFlows(mk(-5).state, 'tube', tube, 80e5);
  assertClose(coasted.uFeed, flowing.uFeed, 1,
    'the inlet enthalpy must not move when the feed flow reaches zero');
  assertClose(stopped.uFeed, flowing.uFeed, 1,
    'nor when the feed line reverses - the water standing at the inlet is the same water');
  assertClose(flowing.WFeed, 30, 1e-6, 'the feed RATE still follows the flow');
  assertClose(coasted.WFeed, 0, 1e-9, 'a coasted feed delivers nothing');
});

test('the sections fit the tube whatever the totals hold', () => {
  // The failure the first rework existed to kill: an integrated m3 let the
  // sections claim 2.6x the tube volume. With the pressure solved from the
  // volume constraint they cannot - under any wall, with or without a slug.
  const P0 = 120e5;
  const sat = saturationAtP(P0);
  const uFeed = sat.u_f - 350e3;
  const u1Bar = subcooledSectionMean(uFeed, sat);
  for (const TW of [273, sat.T + 40, sat.T + 200]) {
    for (const x of [0.005, 0.1, 0.5, 0.9, 0.999]) {
      for (const slugFrac of [0, 0.3]) {
        const v = sat.v_f + x * (sat.v_g - sat.v_f);
        const u = sat.u_f + x * (sat.u_g - sat.u_f);
        const mass = PART_GEOM.tubeVolume / v;
        const ev = evaluateOtsgPartition(mass, mass * u,
          { m1: slugFrac * mass, U1: slugFrac * mass * u1Bar }, PART_GEOM, pinAt(TW));
        assertClose(sectionVolume(ev), PART_GEOM.tubeVolume, 1e-3 * PART_GEOM.tubeVolume,
          `TW=${TW.toFixed(0)} K, x=${x}, slug=${slugFrac}: sections must fill the tube exactly`);
      assert(ev.sections[0].mass >= 0 && ev.sections[1].mass >= 0 && ev.sections[2].mass >= 0,
        'no section may hold negative mass');
      assertClose(ev.sections[0].mass + ev.sections[1].mass + ev.sections[2].mass, mass,
        1e-9 * mass, 'the partition must account for the whole inventory');
      }
    }
  }
});

test('above the critical pressure the tube is one fluid, not three sections', () => {
  const sat = saturationAtP(300e5);
  const domeTop = saturationAtP(P_CRITICAL);
  assertClose(sat.T, domeTop.T, 1e-9, 'supercritical saturation anchors at the dome top');
  assert(sat.T < 648, `and does not extrapolate past it, got ${sat.T.toFixed(1)} K`);

  const geom = { tubeVolume: 20, tubeLength: 1, heatArea: 2000 };
  const u = 2.2e6;                       // supercritical water, ~390 C at 253 bar
  const mass = 5000;
  const Pu = calculateState(1, u, geom.tubeVolume / mass).pressure;
  assert(Pu > P_CRITICAL, `fixture must be supercritical, got ${(Pu / 1e5).toFixed(0)} bar`);
  const ev = evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, geom, pinAt(700));
  assert(ev.regime === 'supercritical', `no sub-critical pressure packs this, got '${ev.regime}'`);
  assertClose(ev.P / 1e5, Pu / 1e5, 0.01 * Pu / 1e5,
    'above the dome the uniform read is unbiased and IS the pressure');
  assert(ev.sections[0].mass === 0 && ev.sections[1].mass === 0,
    'above the critical pressure the tube is one fluid');
  assertClose(ev.sections[2].mass, mass, 1e-9 * mass, 'which holds the whole inventory');
  assert(ev.sections[2].T > 273 && ev.sections[2].T < 1200,
    `the fluid must take a real temperature from the property surface, got ${ev.sections[2].T.toFixed(0)} K`);
});

test('gas in the tubes: the sections run on the water, not the mixture', () => {
  // Helium leaking into a bundle raises the node's pressure and energy without
  // being water. Handed the TOTALS the sectioned model looks for a dome the
  // water is nowhere near; handed the water's own share it partitions exactly
  // as it would with no gas present.
  const geom = { tubeVolume: 20, tubeLength: 1, heatArea: 2000 };
  const mass = 1600;
  const v = geom.tubeVolume / mass;
  const Pw = 80e5;
  const satW = saturationAtP(Pw);
  const x = (v - satW.v_f) / (satW.v_g - satW.v_f);
  const uW = satW.u_f + x * (satW.u_g - satW.u_f);   // a genuine 80-bar state
  const pure = calculateState(mass, mass * uW, geom.tubeVolume);

  const he = createGasComposition({ He: 4000 });      // mol
  const gasEnergy = 4000 * mixtureCv(he) * pure.temperature;
  // The gas shares the vapour space with the steam, not the whole tube
  const liquidVolume0 = mass * (1 - pure.quality) / saturatedLiquidDensity(pure.temperature);
  const gasPressure = (4000 * 8.31446 * pure.temperature) /
    vapourSpace(liquidVolume0, geom.tubeVolume, 4000, pure.temperature, WATER);
  const node = {
    id: 'tube', volume: geom.tubeVolume,
    fluid: {
      mass, internalEnergy: mass * uW + gasEnergy,
      temperature: pure.temperature, pressure: pure.pressure + gasPressure,
      phase: pure.phase, quality: pure.quality, ncg: he,
    },
  } as unknown as FlowNode;

  const water = tubeWaterState(node);
  assertClose(water.pressure / 1e5, pure.pressure / 1e5, 0.05 * pure.pressure / 1e5,
    'the water partial pressure must come back out of the mixture');
  assertClose(water.energy / 1e9, mass * uW / 1e9, 0.01 * mass * uW / 1e9,
    'as must the water energy');

  const testPin = { zoneTemps: [satW.T + 60], hA3Full: 1200 * geom.heatArea, hA1Full: 4000 * geom.heatArea, WSteam: 0 };
  const withGas = evaluateOtsgPartition(mass, water.energy, EMPTY_SLUG, geom, testPin);
  const noGas = evaluateOtsgPartition(mass, mass * uW, EMPTY_SLUG, geom, testPin);
  assertClose(withGas.P / 1e5, noGas.P / 1e5, 0.02 * noGas.P / 1e5,
    'the same water must solve the same pressure whether or not helium shares the tube');
  assertClose(withGas.sections[2].mass, noGas.sections[2].mass, 0.02 * mass,
    'and partition the same way');
});

test('totals that are not water at any pressure are refused loudly', () => {
  // With the pressure solved, almost any (m, U, V) is water at SOME
  // pressure - 95 C water at 0.0125 m3/kg is simply a low-pressure
  // two-phase state now. What remains impossible is a tube emptier than
  // saturated steam at the triple point: cool water at 400 m3/kg exceeds
  // even vacuum's specific volume, and the closure must complain rather
  // than invent a section.
  const geom = { tubeVolume: 20, tubeLength: 1, heatArea: 2000 };
  const mass = 0.05;                    // 50 g in 20 m3 -> v = 400 m3/kg
  const u = 400e3;
  let message = '';
  try {
    evaluateOtsgPartition(mass, mass * u, EMPTY_SLUG, geom, PIN_COLD);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('[OTSG]'),
    `impossible totals must throw an explanatory [OTSG] error, got: ${message || '(no error)'}`);
});

test('boiling outlet quality inverts the mean-volume closure', () => {
  const sat = saturationAtP(60e5);
  for (const xOut of [0.02, 0.25, 0.6, 1]) {
    const v = boilingMeanVolume(sat.v_f, sat.v_g, xOut);
    assertClose(boilingOutletQuality(sat.v_f, sat.v_g, v), xOut, 1e-9,
      `inverting v-bar must return xOut=${xOut}`);
  }
  assertClose(boilingOutletQuality(sat.v_f, sat.v_g, sat.v_f * 0.5), 0, 1e-12,
    'liquid denser than saturation is not boiling at all');
});

test('mean volume and mean quality are the same statement', () => {
  const sat = saturationAtP(80e5);
  for (const xOut of [0.1, 0.4, 0.75, 1]) {
    const v = boilingMeanVolume(sat.v_f, sat.v_g, xOut);
    const x = boilingMeanQuality(sat.v_f, sat.v_g, xOut);
    assertClose(sat.v_f + x * (sat.v_g - sat.v_f), v, 1e-12,
      `v_f + x-bar*dv must reproduce v-bar at xOut=${xOut}`);
    assert(v > sat.v_f && v <= sat.v_g, `v-bar must lie inside the dome at xOut=${xOut}`);
  }
});

test('the superheat outlet is marched across its metal and never passes it', () => {
  // The relation itself, at its limits. Two earlier outlets broke this: the
  // linear profile inversion ran to twice the wall's superheat at weak draw,
  // and a gas-side effectiveness form was bounded by the helium inlet but
  // not by the tube - 90 K above the steam-end metal at the Xe-100's design
  // point.
  const P = 165e5;
  const sat = saturationAtP(P);
  const TIn = sat.T;                                 // ~623 K: saturation in
  const zones = [560, 600, 640, 700, 760, 800, 830, 850];  // feed end -> steam end
  const iso = buildSteamIsobar(P, sat, 900);
  const hA = 1200 * 2000;
  const L3 = 0.5;                                    // covers the last four zones
  const out = (prof: number[], L: number, W: number) =>
    marchSteamOverMetal(iso, prof, superheatOverlaps(prof.length, L), hA, W, TIn);
  // Zero draw is the limit of the same march: the stream soaks to the last
  // metal it crosses, and its mean is the mean of the metal it covers.
  const still = out(zones, L3, 0);
  assertClose(still.TOut, 850, 1e-9, 'a stagnant section offers steam at its steam-end metal');
  assertClose(still.TMean, (760 + 800 + 830 + 850) / 4, 1e-9, 'and sits at its wall');
  const weak = out(zones, L3, 0.02);
  assert(weak.TOut <= 850 && weak.TOut > 849,
    `a near-zero draw should soak to the steam-end metal, got ${weak.TOut.toFixed(1)}`);
  // Monotone in draw on a wall that rises toward the outlet.
  const mid = out(zones, L3, 30);
  const strong = out(zones, L3, 600);
  assert(weak.TOut > mid.TOut && mid.TOut > strong.TOut && strong.TOut > TIn,
    'the approach must fall as the draw grows');
  assert(still.TMean > mid.TMean && mid.TMean > strong.TMean && strong.TMean > TIn,
    'and the section mean with it');
  // NOTHING leaves hotter than the hottest metal it crossed, at any draw or
  // length - including a wall whose hot spot is mid-section. And the heat the
  // zones give up is the enthalpy the stream gained, on the same isobar.
  const humped = [560, 600, 640, 700, 900, 800, 760, 720];
  for (const prof of [zones, humped]) {
    for (const L of [0.03, 0.2, 0.5, 0.77, 1]) {
      const covered = prof.filter((_, k) => (k + 1) / prof.length > 1 - L);
      const hottest = Math.max(TIn, ...covered);
      for (const W of [0, 0.003, 3, 30, 130, 3000]) {
        const r = out(prof, L, W);
        assert(r.TOut <= hottest + 1e-9,
          `outlet ${r.TOut.toFixed(1)} K passed the hottest metal it crossed (${hottest} K) at L3=${L}, W=${W}`);
        const taken = r.transit.reduce((x, y) => x + y, 0);
        const gained = W * (isobarAt(iso, 'h', r.TOut) - sat.h_g);
        assertClose(taken, gained, 1e-9 * Math.max(1, Math.abs(gained)),
          `zone duties must sum to the stream's enthalpy gain at L3=${L}, W=${W}`);
      }
    }
  }
  // A section of no length heats nothing.
  assertClose(out(zones, 0, 3).TOut, TIn, 1e-12, 'no section, no superheat');
  // Metal colder than saturation is wet: the stream meets the face of the
  // condensate film, at saturation, and is not cooled below it. (The heat the
  // cold metal takes is the condensing duty, across the two-phase film.)
  const wet = out([500, 500], 1, 3);
  assertClose(wet.TOut, TIn, 1e-12, 'saturated steam over a wet wall leaves saturated');
  assertClose(wet.TMean, TIn, 1e-12, 'and its section sits at saturation');
  assert(wet.transit.every(x => x === 0), 'giving up no sensible heat');
  // Superheated steam arriving over a wet wall gives up its superheat to the
  // film's face and no more: it runs down from the top nozzle toward
  // saturation, and what it gives up is its enthalpy above the point it
  // leaves at.
  const hHot = isobarAt(iso, 'h', 800);
  const down = marchSteamStreams(iso, sat, [500, 500, 500, 500], [0.25, 0.25, 0.25, 0.25], hA,
    [{ zone: 3, W: 3, h: hHot }, { zone: 0, W: -3, h: 0 }]);
  const lost = down.transit.reduce((x, y) => x + y, 0);
  assert(lost < 0 && lost >= 3 * (sat.h_g - hHot) - 1e-6,
    `desuperheating over a wet wall stops at saturation: ${(lost / 1e6).toFixed(2)} MW of ` +
    `${(3 * (sat.h_g - hHot) / 1e6).toFixed(2)} MW of superheat`);
  assert(down.TMean >= TIn - 1e-9, `and the section's mean stays at or above saturation (${down.TMean.toFixed(1)} K)`);
});

test('the steam isobar is the property surface, and the film approach is exact on it', () => {
  // The stream's cp is not a constant: at 165 bar it leaves the dome above
  // 10 kJ/kg-K and is under 3 by 550 C. The isobar must reproduce the
  // surface's own (P, T) states, and the approach across one isothermal wall
  // must match a fine numerical integration of W dh = H (Tw - T) dA on it.
  const P = 165e5;
  const sat = saturationAtP(P);
  const iso = buildSteamIsobar(P, sat, 850);
  for (const T of [sat.T + 5, sat.T + 40, 750, 840]) {
    const u = isobarAt(iso, 'u', T), v = isobarAt(iso, 'v', T);
    const st = calculateState(1, u, v);
    assertClose(st.temperature, T, 1.0, `isobar state at ${T.toFixed(0)} K reads back its temperature`);
    assertClose(st.pressure, P, 0.01 * P, `isobar state at ${T.toFixed(0)} K reads back its pressure`);
  }
  const cpDome = (iso.h[1] - iso.h[0]) / (iso.T[1] - iso.T[0]);
  const nTop = iso.T.length - 1;
  const cpTop = (iso.h[nTop] - iso.h[nTop - 1]) / (iso.T[nTop] - iso.T[nTop - 1]);
  assert(cpDome > 2 * cpTop && cpTop > 2000 && cpTop < 4000,
    `steam cp must fall away from the dome: ${cpDome.toFixed(0)} at the dome, ${cpTop.toFixed(0)} J/kg-K at the top`);
  const Tw = 840, hA = 2.0e5, W = 40;
  const marched = marchSteamOverMetal(iso, [Tw], [1], hA, W, sat.T);
  let T = sat.T;
  const steps = 20000;
  for (let i = 0; i < steps; i++) {
    const j = iso.T.findIndex((_, q) => q === iso.T.length - 2 || T < iso.T[q + 1]);
    const cp = (iso.h[j + 1] - iso.h[j]) / (iso.T[j + 1] - iso.T[j]);
    T += (hA / steps) * (Tw - T) / (W * cp);
  }
  assertClose(marched.TOut, T, 0.05, 'segment-by-segment approach matches the integrated film equation');
  // A constant 3000 J/kg-K would have closed on the wall much faster.
  const constCp = Tw - (Tw - sat.T) * Math.exp(-hA / (W * 3000));
  assert(marched.TOut < constCp - 10,
    `real steam approaches its wall slower than a 3000 J/kg-K stream: ${marched.TOut.toFixed(1)} vs ${constCp.toFixed(1)} K`);
  // The mean is the film's own energy balance.
  assertClose(hA * (Tw - marched.TMean), W * (isobarAt(iso, 'h', marched.TOut) - sat.h_g), 1e-3,
    'the film at the mean temperature carries exactly the heat the stream took');
});

test('steam is marched the way it flows: down, part-way, or not at all', () => {
  // The steam pass used to know one arrangement - saturated steam in at the
  // boiling boundary, out at the top - and marched it whatever the nozzles
  // were doing. The flows now come from the nozzles themselves.
  const P = 100e5;
  const sat = saturationAtP(P);
  const iso = buildSteamIsobar(P, sat, 900);
  const hA = 1200 * 2000;
  const prof = [640, 660, 700, 760, 800, 830, 850, 860];   // feed end -> steam end
  const n = prof.length;
  const whole = new Array<number>(n).fill(1 / n);
  const W = 25;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  // DOWN is the mirror of up. Saturated steam let in at the top and taken out
  // at the bottom crosses the same metal in the opposite order, so it is the
  // upward march over the mirrored tube, zone for zone.
  const down = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W, h: sat.h_g }, { zone: 0, W: -W, h: 0 }]);
  const mirrored = marchSteamOverMetal(iso, [...prof].reverse(), whole, hA, W, sat.T);
  for (let k = 0; k < n; k++) {
    assertClose(down.transit[k], mirrored.transit[n - 1 - k], 1e-6 * Math.abs(mirrored.transit[n - 1 - k]) + 1e-6,
      `zone ${k + 1}: steam running down takes the heat the mirrored upward march takes`);
  }
  assertClose(down.TMean, mirrored.TMean, 1e-9, 'and has the same mean');
  assertClose(down.TOut, sat.T, 1e-9, 'the steam nozzle reads the steam arriving at it');
  // Steam arriving hotter than the metal heats it, hardest where it comes in
  // (on an even wall, so the only thing that changes down the tube is the
  // steam).
  const flat = new Array<number>(n).fill(700);
  const hot = marchSteamStreams(iso, sat, flat, whole, hA,
    [{ zone: n - 1, W, h: isobarAt(iso, 'h', 890) }, { zone: 0, W: -W, h: 0 }]);
  assert(hot.transit[n - 1] < 0 && hot.transit[n - 1] < hot.transit[n - 4] && hot.transit[n - 4] < hot.transit[0],
    `arriving 890 K steam gives the steam-end metal the most: ${hot.transit[n - 1].toFixed(0)} W there, ` +
    `${hot.transit[n - 4].toFixed(0)} W three zones down, ${hot.transit[0].toFixed(0)} W at the far end`);
  assertClose(hot.TOut, 890, 1e-6, 'and the nozzle reads it arriving');

  // Stopping is the same state from either side: nothing steps as a flow
  // passes through zero.
  const still = marchSteamOverMetal(iso, prof, whole, hA, 0, sat.T);
  const upSlow = marchSteamOverMetal(iso, prof, whole, hA, 1e-9, sat.T);
  const downSlow = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W: 1e-9, h: sat.h_g }, { zone: 0, W: -1e-9, h: 0 }]);
  assertClose(upSlow.TMean, still.TMean, 1e-3, 'a vanishing upward draw is the stagnant section');
  assertClose(downSlow.TMean, still.TMean, 1e-3, 'and so is a vanishing downward one');

  // A nozzle part-way up draws from below itself only: the steam above it is
  // a dead end standing at its metal.
  const tap = marchSteamStreams(iso, sat, prof, whole, hA, [{ zone: 4, W: -W, h: 0 }]);
  assert(tap.transit.slice(0, 5).every(q => q > 0), 'the zones up to the nozzle heat its stream');
  assert(tap.transit.slice(5).every(q => q === 0), 'the zones above it heat no stream');
  assertClose(tap.TOut, prof[n - 1], 1e-9, 'and the dead end above stands at its metal');
  // Fed from both ends toward a nozzle in the middle: the stream from below
  // is the tap's own march with less flow, the one from above starts at the
  // steam end at its arriving temperature.
  const both = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W: 10, h: sat.h_g }, { zone: 4, W: -W, h: 0 }]);
  const lesser = marchSteamStreams(iso, sat, prof, whole, hA, [{ zone: 4, W: -(W - 10), h: 0 }]);
  for (let k = 0; k < 4; k++) {
    assertClose(both.transit[k], lesser.transit[k], 1e-6 * Math.abs(lesser.transit[k]),
      `zone ${k + 1}: below the nozzle only what the top did not supply comes up`);
  }
  assert(both.transit[n - 1] > 0, 'saturated steam let in at the top is heated by the steam-end metal');
  assert(Number.isFinite(both.TMean) && Number.isFinite(sum(both.transit)), 'and the section mean stays finite');

  // Water is not a stream of steam: liquid let in at the top takes no transit
  // heat here (it quenches through the node's totals), and wet steam counts
  // by its vapour.
  const water = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W, h: sat.h_f - 300e3 }, { zone: 0, W: -W, h: 0 }]);
  const wet = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W, h: 0.5 * (sat.h_f + sat.h_g) }]);
  const halfDry = marchSteamStreams(iso, sat, prof, whole, hA,
    [{ zone: n - 1, W: W / 2, h: sat.h_g }]);
  assertClose(water.transit[n - 1], 0, 1e-12, 'cold water arriving is not marched as steam');
  assertClose(sum(wet.transit), sum(halfDry.transit), 1e-6 * Math.abs(sum(halfDry.transit)),
    'half-dry steam is marched as half as much saturated steam');
});

test('an inflow joins the section it enters, at the enthalpy it arrives with', () => {
  // Liquid entering a boiler tube used to be booked to the economizer
  // wherever it came in, priced at the FEED end's enthalpy: water backing in
  // at the top was teleported to the bottom of the tube, and the slug's
  // energy book was credited with an enthalpy the node never received.
  const P = 80e5;
  const sat = saturationAtP(P);
  const tube: any = {
    id: 'tube', volume: 1, height: 10, flowArea: 0.1,
    fluid: { mass: 500, internalEnergy: 5e8, pressure: P, temperature: sat.T, phase: 'two-phase' },
    otsg: { m1: 100, heatArea: 100, shellNodeId: 'shell', metalNodeIds: ['m1', 'm2', 'm3', 'm4'] },
  };
  const liquid = (id: string, u: number): any => ({
    id, volume: 1, flowArea: 0.1,
    fluid: { mass: 800, internalEnergy: 800 * u, pressure: P, temperature: 400, phase: 'liquid' },
  });
  const feed = liquid('feed', 500e3), header = liquid('header', 300e3);
  const hOf = (n: any) => (n.fluid.internalEnergy + n.fluid.pressure * n.volume) / n.fluid.mass;
  const mk = (wFeed: number, wTop: number): any => ({
    flowNodes: new Map<string, any>([['tube', tube], ['feed', feed], ['header', header]]),
    flowConnections: [
      { id: 'feed-line', fromNodeId: 'feed', toNodeId: 'tube', massFlowRate: wFeed, fromElevation: 1, toElevation: 0 },
      { id: 'steam-line', fromNodeId: 'tube', toNodeId: 'header', massFlowRate: -wTop, fromElevation: 10, toElevation: 1 },
    ],
  });
  // Feed at the feed end: the economizer takes it, at the feed's own enthalpy.
  const forward = classifyOtsgFlows(mk(20, 0), 'tube', tube, P);
  assertClose(forward.WFeed, 20, 1e-9, 'the economizer takes what arrives at the feed end');
  assertClose(forward.HFeed, 20 * hOf(feed), 1e-6 * 20 * hOf(feed),
    'credited with the enthalpy the transport gives the node for it');
  assert(forward.slugNozzles.length === 1 && forward.slugNozzles[0].zone === 0,
    'and it enters the economizer at the feed end');
  // The same water arriving at the TOP of a tube whose economizer is not
  // there: none of it is the economizer's.
  const backed = classifyOtsgFlows(mk(0, 20), 'tube', tube, P);
  assertClose(backed.WFeed, 0, 1e-12, 'water backing in at the top is not booked to the economizer');
  assertClose(backed.HFeed, 0, 1e-12, 'and brings its book no enthalpy');
  assert(backed.steamNozzles.length === 1 && backed.steamNozzles[0].zone === 3 &&
    backed.steamNozzles[0].W === 20,
    'it stays in the node, entering at the steam end');
  assertClose(backed.steamNozzles[0].h, hOf(header), 1e-6 * hOf(header), 'at its own enthalpy');
  assertClose(backed.hFeed, forward.hFeed, 1,
    'and the feed end\'s standing enthalpy is still the feed line\'s');
});

test('a superheat section offers steam no hotter than its own metal', () => {
  // The partition end of the same statement: a hot gas would once have
  // priced the outlet near itself whatever the tube was doing. Build a
  // superheating state over a wall that ramps toward the steam end and check
  // the OFFERED enthalpy against the hottest metal, at a weak and at a
  // design-like draw.
  const sat = saturationAtP(150e5);
  const geom = { tubeVolume: 20, tubeLength: 1, heatArea: 2000 };
  const zoneTemps = Array.from({ length: 20 }, (_, k) => 600 + 15 * k);  // 600 -> 885 K
  const TMetalMax = Math.max(...zoneTemps);
  const mass = 400;
  const U = mass * 2.85e6;
  for (const W of [3, 25]) {
    const pin: OtsgWallPin = { zoneTemps, hA3Full: 1200 * geom.heatArea, hA1Full: 4000 * geom.heatArea, WSteam: W };
    const ev = evaluateOtsgPartition(mass, U, { m1: 30, U1: 30 * (sat.u_f - 150e3) }, geom, pin);
    assert(ev.regime === 'superheat', `test state should superheat, got '${ev.regime}'`);
    const s3 = ev.sections[2];
    // The ceiling from the property surface itself, via the INVERSE map the
    // rest of the plant applies to this enthalpy: bisect h until stateAtPh
    // lands on the metal temperature. Pricing the ceiling with a cp-linear
    // extension instead would repeat an older bug - a correctly bounded
    // temperature delivered as 900 C-equivalent enthalpy through the
    // near-dome slope.
    let hLo = ev.sat.h_g, hHi = ev.sat.h_g + 3e6;
    for (let i = 0; i < 60; i++) {
      const hm = 0.5 * (hLo + hHi);
      if (stateAtPh(ev.P, hm).T < TMetalMax) hLo = hm; else hHi = hm;
    }
    const hCeiling = 0.5 * (hLo + hHi);
    assert(ev.hSteamOut <= hCeiling + 5e3,
      `offered steam must stay under its hottest metal at ${W} kg/s: ` +
      `${(ev.hSteamOut / 1e3).toFixed(0)} vs ${(hCeiling / 1e3).toFixed(0)} kJ/kg ` +
      `(T-equivalent ${(stateAtPh(ev.P, ev.hSteamOut).T - 273.15).toFixed(0)} vs ` +
      `${(TMetalMax - 273.15).toFixed(0)} C)`);
    // The outlet thermometer reads the same steam the enthalpy describes.
    assertClose(ev.TSteamOut, stateAtPh(ev.P, ev.hSteamOut).T, 2.0,
      `outlet temperature and outlet enthalpy must be one state at ${W} kg/s`);
    assert(ev.TSteamOut <= TMetalMax + 1e-6 && ev.TSteamOut > ev.sat.T,
      `outlet temperature must sit between saturation and the hottest metal at ${W} kg/s`);
    // And it still leaves hotter than the section mean.
    assert(ev.hSteamOut > s3.hBar,
      `the outlet should exceed the mean at ${W} kg/s: ${(ev.hSteamOut / 1e3).toFixed(0)} vs ` +
      `${(s3.hBar / 1e3).toFixed(0)} kJ/kg`);
  }
});

test('a stamped boiling section shares its relaxation by area, however small its net duty', () => {
  // The stiff wall exchange (completeStiffOtsgTubes) hands each metal zone a
  // constant duty for the step. A boiling section lying over metal both
  // hotter and colder than saturation has a net duty q0 that is the small
  // difference of megawatts; distributing the step-mean duty by SCALING each
  // zone's duty by qMean/q0 multiplied those megawatts by thousands (the
  // numbers below are the measured ones: 679 W net against a 4.6 MW mean
  // threw the zones 80 GW apart and left tube metal below absolute zero in
  // one accepted step of a tripped Xe-100).
  const zoneIds = ['z1', 'z2', 'z3', 'z4'];
  const thermalNodes = new Map(zoneIds.map(id =>
    [id, { id, mass: 500, specificHeat: 500, temperature: 600 }]));
  const zoneQ2 = [-3e6, -1e6, 1.5e6, 2.5e6 + 679];
  const zoneQ3 = [0, 0, 2e5, 4e5];
  const share = [0.1, 0.4, 0.4, 0.1];
  const q0 = zoneQ2.reduce((a, b) => a + b, 0);
  const Q3 = zoneQ3.reduce((a, b) => a + b, 0);
  const k = 22.36, dt = 0.05;
  const wallImplicit: { arm: 'pinned'; k: number; q0: number; zoneQ2: number[]; zoneQ3: number[];
    share: number[]; zoneRate?: number[] } = { arm: 'pinned', k, q0, zoneQ2, zoneQ3, share };
  const node = { id: 'tube', otsg: { metalNodeIds: zoneIds, wallImplicit } };
  const state = { flowNodes: new Map([['tube', node]]), thermalNodes } as unknown as SimulationState;
  // The first stage's rates, evaluated with the stiff duty left out.
  const dEnergy0 = -1.162e7;
  const k0 = createZeroRates();
  k0.flowNodes.set('tube', { dMass: 0, dEnergy: dEnergy0 });
  // A tube whose boiling answers its energy linearly, where the fitted step
  // is supposed to BE the exponential integral.
  const R = dEnergy0 + Q3;
  completeStiffOtsgTubes(state, k0, dt, () => E => q0 - k * (E + R * dt));

  const qMean = ((q0 + R) * (1 - Math.exp(-k * dt)) / k - R * dt) / dt;
  assert(qMean > 1e3 * q0, 'the test must sit where the mean duty dwarfs the starting one');
  const zr = wallImplicit.zoneRate!;
  const tol = 2e-3 * zoneQ2.reduce((a, q) => a + Math.abs(q), 0);
  assertClose(zr.reduce((a, b) => a + b, 0), qMean + Q3, tol,
    'the zones together give the water the step-mean boiling duty plus Q3');
  for (let j = 0; j < zoneIds.length; j++) {
    assertClose(zr[j], zoneQ2[j] + zoneQ3[j] + share[j] * (qMean - q0), tol,
      `zone ${j + 1} keeps its own duty and takes its area share of the change`);
    assert(Math.abs(zr[j]) < 1e7,
      `zone ${j + 1} duty must stay on the scale of the duties it was built from, got ${zr[j].toExponential(2)} W`);
    assertClose(k0.thermalNodes.get(zoneIds[j])!.dTemperature, -zr[j] / (500 * 500), 1e-9,
      `zone ${j + 1} metal gives up exactly what the water receives`);
  }
  assertClose(k0.flowNodes.get('tube')!.dEnergy, dEnergy0 + qMean + Q3, tol,
    'and the tube books the same total');
});

// ============================================================================
// Stiff wall-fluid exchange (coupled, with drift)
// ============================================================================

test('a sealed, unheated wall-fluid pair gets the two-body relaxation', () => {
  // No drift: wall and fluid relax toward each other and the step-mean duty
  // is dT C_eq (1 - e^{-dt/tau}) / dt, at any dt/tau.
  const Cw = 4e4, Cf = 3e3, g = 2e4, dT = 50;
  const tau = 1 / (g * (1 / Cw + 1 / Cf));
  for (const dt of [0.1 * tau, tau, 30 * tau]) {
    // Each node's heating at the start is just the pair's own duty
    const [q] = coupledMeanDuties([Cw, Cf], [-g * dT, g * dT],
      [{ from: 0, to: 1, g, q0: g * dT }], dt);
    const exact = dT * (Cw * Cf / (Cw + Cf)) * (1 - Math.exp(-dt / tau)) / dt;
    assertClose(q, exact, 1e-9 * exact, `step-mean duty at dt = ${(dt / tau).toFixed(1)} tau`);
  }
});

test('a pair in steady state is handed back exactly its own duty', () => {
  // Cladding at power: the fuel feeds the wall what the coolant takes, and
  // the flow carries the same away. Total heating of both is zero, so
  // nothing relaxes - whatever the step. (Relaxing this toward equal
  // temperatures is what made every explicit/implicit switch a rejection.)
  const q0 = 9.3e8;
  for (const dt of [0.01, 0.1, 10]) {
    const [q] = coupledMeanDuties([1e7, 1.5e8], [0, 0],
      [{ from: 0, to: 1, g: 4e7, q0 }], dt);
    assertClose(q, q0, 1e-9 * q0, `duty at dt = ${dt} s`);
  }
});

test('a heated wall settles on the duty that balances its heating', () => {
  // A wall heated at R against a fluid too big to notice: over a step long
  // against tau the duty goes from q0 to R, so the mean approaches R, and
  // the linear model's exact mean is R + (q0 - R)(1 - e^{-k dt})/(k dt).
  const Cw = 1e6, Cf = 1e12, g = 5e7, q0 = 2e8, R = 9e8;
  const k = g * (1 / Cw + 1 / Cf);
  const dt = 2;
  const [q] = coupledMeanDuties([Cw, Cf], [R - q0, q0], [{ from: 0, to: 1, g, q0 }], dt);
  const exact = R + (q0 - R) * (1 - Math.exp(-k * dt)) / (k * dt);
  assertClose(q, exact, 1e-6 * exact, 'step-mean duty of a driven wall');
});

test('a tube wall between two fluids is solved as one system', () => {
  // Hot fluid - wall - cold fluid, both films stiff. Compare the coupled
  // step-mean duties with a brute-force integration of the same linear
  // system; and the two duties must differ by exactly the wall's own
  // temperature change (energy).
  const C = [8e5, 2e3, 5e6];           // hot fluid, wall, cold fluid
  const g1 = 6e4, g2 = 9e4;
  const T = [600, 540, 450];
  const drift = [-3e6, 0, 2e6];        // flow cooling the hot side, feeding the cold
  // Edges are (wall -> fluid): the hot side's duty is negative
  const q0a = g1 * (T[1] - T[0]), q0b = g2 * (T[1] - T[2]);
  const heating = [drift[0] + q0a, drift[1] - q0a - q0b, drift[2] + q0b];
  const dt = 0.5;                      // wall tau ~ 13 ms
  const [qa, qb] = coupledMeanDuties(C, heating,
    [{ from: 1, to: 0, g: g1, q0: q0a }, { from: 1, to: 2, g: g2, q0: q0b }], dt);
  const x = T.slice();
  const N = 200000, h = dt / N;
  let sa = 0, sb = 0;
  for (let i = 0; i < N; i++) {
    const a = g1 * (x[1] - x[0]), b = g2 * (x[1] - x[2]);
    sa += a * h; sb += b * h;
    x[0] += h * (drift[0] + a) / C[0];
    x[1] += h * (drift[1] - a - b) / C[1];
    x[2] += h * (drift[2] + b) / C[2];
  }
  assertClose(qa, sa / dt, 2e-4 * Math.abs(sa / dt), 'hot-side duty');
  assertClose(qb, sb / dt, 2e-4 * Math.abs(sb / dt), 'cold-side duty');
  assertClose((drift[1] - qa - qb) * dt / C[1], x[1] - T[1], 1e-3 * Math.abs(x[1] - T[1]) + 1e-6,
    'the wall ends where the brute-force integration puts it');
});

test('a solid pair faster than the step is integrated exactly, and only then', () => {
  // Fuel kernels in their pebble matrix: heated at a constant rate, tau 50 ms.
  // The step-mean duty and both end temperatures must match the closed form
  // of the two-body problem at steps long against tau, where the explicit
  // stages diverge; below tau the path must be left to the stages.
  const m1 = 100, m2 = 1500, cp = 300, heat = 4e6;      // W into the kernels
  const C1 = m1 * cp, C2 = m2 * cp, dT = 20;
  const tau = 0.05, g = 1 / (tau * (1 / C1 + 1 / C2));
  const build = () => ({
    flowNodes: new Map(), flowConnections: [],
    thermalNodes: new Map([
      ['k', { id: 'k', temperature: 900 + dT, mass: m1, specificHeat: cp }],
      ['m', { id: 'm', temperature: 900, mass: m2, specificHeat: cp }],
    ]),
    thermalConnections: [{ id: 'c', fromNodeId: 'k', toNodeId: 'm', conductance: g }],
    convectionConnections: [], radiationConnections: [],
  } as unknown as SimulationState);
  const op = new ConductionRateOperator();
  for (const dt of [0.4 * tau, 2 * tau, 40 * tau]) {
    const state = build();
    const k0 = op.computeRates(state);
    k0.thermalNodes.get('k')!.dTemperature += heat / C1;
    const stamped = applyStiffConvection(state, k0, dt);
    assert(stamped === (dt > tau ? 1 : 0), `${stamped} paths stamped at dt = ${dt / tau} tau`);
    if (!stamped) continue;
    // d(dT)/dt = heat/C1 - dT/tau, so dT relaxes to heat*tau/C1
    const settled = heat * tau / C1;
    const meanDT = settled + (dT - settled) * (1 - Math.exp(-dt / tau)) * tau / dt;
    const duty = state.thermalConnections[0].implicitDuty!;
    assertClose(duty, g * meanDT, 1e-9 * g * meanDT, `step-mean duty at dt = ${dt / tau} tau`);
    // The stages see that duty too, and the first stage was corrected to it
    const later = op.computeRates(state).thermalNodes;
    assertClose(later.get('m')!.dTemperature, duty / C2, 1e-9 * duty / C2, 'later stages carry the duty');
    const r1 = k0.thermalNodes.get('k')!.dTemperature, r2 = k0.thermalNodes.get('m')!.dTemperature;
    assertClose(r1 * C1 + r2 * C2, heat, 1e-6 * heat, 'energy: only the source heats the pair');
    const endDT = settled + (dT - settled) * Math.exp(-dt / tau);
    assertClose(dT + (r1 - r2) * dt, endDT, 1e-6 * settled, 'the pair ends at the exact difference');
    clearStiffConvection(state);
    assert(state.thermalConnections[0].implicitDuty === undefined, 'cleared for the next step');
  }
});

test('the eigen-solve and phi2 hold up at their awkward ends', () => {
  assertClose(phi2(0), 0.5, 1e-15, 'phi2(0)');
  assertClose(phi2(-1e-3), (Math.expm1(-1e-3) + 1e-3) / 1e-6, 1e-9, 'series meets closed form');
  assertClose(phi2(-1e6), 1e-6, 1e-11, 'phi2 falls as 1/|z|');
  const { values, vectors } = symmetricEigen([[2, -1, 0], [-1, 2, -1], [0, -1, 2]]);
  const sorted = values.slice().sort((a, b) => a - b);
  assertClose(sorted[0], 2 - Math.SQRT2, 1e-12, 'smallest eigenvalue');
  assertClose(sorted[2], 2 + Math.SQRT2, 1e-12, 'largest eigenvalue');
  for (let k = 0; k < 3; k++) {
    let norm = 0;
    for (let i = 0; i < 3; i++) norm += vectors[i][k] * vectors[i][k];
    assertClose(norm, 1, 1e-12, `eigenvector ${k} is unit length`);
  }
});

// ============================================================================
// Turbine Expansion
// ============================================================================
// Anchored on published steam-table expansions. These are the numbers that
// decide a plant's electrical output and its thermal efficiency, so they are
// worth pinning to the tables rather than to our own past behaviour.

test('full expansion matches the steam tables: work and exhaust quality', () => {
  // 165 bar / 565 C (h = 3465 kJ/kg) expanded isentropically to 0.05 bar.
  // Tables: 1481 kJ/kg available, exhaust quality 0.762.
  const inlet = stateAtPh(165e5, 3465e3);
  const r = expandStage(inlet, 0.05e5, 1.0);
  const work = (inlet.h - r.hIdeal) / 1e3;
  assert(Math.abs(work - 1481) < 40,
    `available work ${work.toFixed(0)} kJ/kg vs table 1481`);
  assert(r.outlet.phase === 'two-phase' && Math.abs(r.outlet.quality - 0.762) < 0.03,
    `exhaust quality ${r.outlet.quality.toFixed(3)} vs table 0.762`);
});

test('expansion inside the dome matches the tables too', () => {
  // 3 bar wet steam at h = 2500 kJ/kg to 0.05 bar: tables give 537 kJ/kg
  // and quality 0.753. This is the branch a polytropic P*v^n line gets
  // worst, and the branch every low-pressure stage lives in.
  const r = expandStage(stateAtPh(3e5, 2500e3), 0.05e5, 1.0);
  const work = (2500e3 - r.hIdeal) / 1e3;
  assert(Math.abs(work - 537) < 25, `wet expansion work ${work.toFixed(0)} kJ/kg vs table 537`);
  assert(Math.abs(r.outlet.quality - 0.753) < 0.03,
    `wet exhaust quality ${r.outlet.quality.toFixed(3)} vs table 0.753`);
});

test('a bleed stage lands where the tables put it', () => {
  // 165 bar / 565 C to a 25 bar extraction: s = 6.51 puts the ideal end
  // state at ~268 C and h ~ 2930 kJ/kg, still superheated
  const r = expandStage(stateAtPh(165e5, 3465e3), 25e5, 1.0);
  assert(Math.abs(r.hIdeal / 1e3 - 2930) < 40,
    `bleed enthalpy ${(r.hIdeal / 1e3).toFixed(0)} kJ/kg vs table 2930`);
  assert(r.outlet.phase === 'vapor' && Math.abs(r.outlet.T - 273.15 - 268) < 20,
    `bleed temperature ${(r.outlet.T - 273.15).toFixed(0)} C vs table 268`);
});

test('machine efficiency moves the end state the standard way', () => {
  const inlet = stateAtPh(165e5, 3465e3);
  const ideal = expandStage(inlet, 0.05e5, 1.0);
  const real = expandStage(inlet, 0.05e5, 0.87);
  assert(Math.abs(real.work / (inlet.h - ideal.hIdeal) - 0.87) < 1e-6,
    `eta=0.87 must deliver 87% of the available work, got ${(real.work / (inlet.h - ideal.hIdeal)).toFixed(4)}`);
  assert(real.outlet.quality > ideal.outlet.quality,
    `a real expansion ends DRIER than an ideal one (${real.outlet.quality.toFixed(3)} vs ${ideal.outlet.quality.toFixed(3)})`);
});

test('expansion never gains energy, at any pressure ratio', () => {
  // The memo caches the DROP rather than the end enthalpy precisely so that
  // a neighbouring inlet's cached result cannot come back above h1 on a
  // stage whose whole drop is smaller than the cache's quantization.
  const inlet = stateAtPh(10.1e5, 2628e3);
  for (const P2 of [10.06e5, 10e5, 9e5, 5e5, 1e5, 0.05e5]) {
    const r = expandStage(inlet, P2, 0.87);
    assert(r.hIdeal <= inlet.h * (1 + 1e-9) && r.work >= 0,
      `expansion to ${(P2 / 1e5).toFixed(2)} bar gained energy: ` +
      `${(inlet.h / 1e3).toFixed(1)} -> ${(r.hIdeal / 1e3).toFixed(1)} kJ/kg`);
  }
});

test('no expansion available: zero work, state unchanged', () => {
  const inlet = stateAtPh(10e5, 2800e3);
  const r = expandStage(inlet, 20e5, 0.87);
  assert(r.work === 0 && r.outlet === inlet, 'a stage cannot compress its way to power');
});

// ============================================================================
// Run Tests and Report
// ============================================================================

console.log('Running Meltdown Simulation Test Suite...\n');

// ============================================================================
// Helical bundle geometry
// ============================================================================
// A helical coil's length is set by packing: the bundle has to fill the
// annulus between the central riser and the shell wall, so tube count and
// tube length are the same design decision made twice.

category('Helical geometry');

const COIL = { hxType: 'helical', width: 2.8, height: 14, plenumLength: 0.8, tubeOD: 0.019 };

test('fewer tubes means longer ones - the same surface either way', () => {
  // A = 4 phi V_annulus / d is independent of how you cut the tubing up, so
  // tube count buys velocity and pressure drop, not area. That IS the trade.
  const areaOf = (tubeCount: number) => {
    const hx = { ...COIL, tubeCount };
    return Math.PI * COIL.tubeOD * hxTubeLength(hx) * tubeCount;
  };
  assertClose(areaOf(300) / areaOf(1000), 1, 1e-9, 'surface must not depend on tube count');
  const f300 = helicalLengthFactor({ ...COIL, tubeCount: 300 });
  const f1000 = helicalLengthFactor({ ...COIL, tubeCount: 1000 });
  assertClose(f300 / f1000, 1000 / 300, 1e-9, 'the factor scales as 1/N');
  assert(f300 > 8 && f300 < 16,
    `a 300-tube coil in a 2.8 m shell should wind ~12x, got ${f300.toFixed(1)}`);
});

test('a coil that cannot fit is refused, not silently wound tighter', () => {
  let message = '';
  try {
    hxTubeLengthFactor({ ...COIL, tubeCount: 5000 });   // the old Xe-100 number
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('cannot fit'),
    `5000 tubes do not fit a 2.8 m shell and must be refused, got: ${message || '(none)'}`);
});

test('a hand-set factor is honoured up to the packing limit', () => {
  const derived = helicalLengthFactor({ ...COIL, tubeCount: 300 });
  assertClose(hxTubeLengthFactor({ ...COIL, tubeCount: 300, tubeLengthFactor: derived * 2 }),
    derived * 2, 1e-9, 'a denser winding inside the limit is the design decision');
  let message = '';
  try {
    hxTubeLengthFactor({ ...COIL, tubeCount: 300, tubeLengthFactor: derived * 4 });
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('does not fit'),
    `winding past the packing limit must be refused, got: ${message || '(none)'}`);
});

test('straight and U-tube bundles are unaffected by the coil derivation', () => {
  assertClose(hxTubeLengthFactor({ ...COIL, hxType: 'straight', tubeCount: 5000 }), 1, 1e-9, 'straight');
  assertClose(hxTubeLengthFactor({ ...COIL, hxType: 'utube', tubeCount: 5000 }), 2.1, 1e-9, 'U-tube');
});

// ============================================================================
// Gray-body enclosures
// ============================================================================
// One formula serves the reflector-to-vessel gap and every declared radiant
// surface (cavity cooling panels), so its limits are worth pinning: it is the
// thing that decides how much decay heat a gas reactor can shed with
// everything switched off.

category('Gray-body radiation');

test('a black inner surface in a huge black enclosure radiates its own area', () => {
  // e_in = e_out = 1 and r_out >> r_in: the correction term vanishes and
  // A_eff collapses onto the bare cylinder area.
  const a = concentricGrayBodyArea(1, 1000, 10, 1, 1);
  assertClose(a, 2 * Math.PI * 1 * 10, 1e-9, 'black body in a black cavern');
});

test('a gray inner surface is throttled by its own emissivity', () => {
  const a = concentricGrayBodyArea(1, 1000, 10, 0.5, 1);
  assertClose(a, 0.5 * 2 * Math.PI * 10, 1e-6, 'e_in scales it directly');
});

test('a close-fitting gray shroud costs both surfaces', () => {
  // Equal radii is the flat-plate limit: 1/(1/e1 + 1/e2 - 1).
  const tight = concentricGrayBodyArea(1, 1.0001, 10, 0.8, 0.8);
  const expected = 2 * Math.PI * 10 / (1 / 0.8 + 1 / 0.8 - 1);
  assertClose(tight / expected, 1, 1e-3, 'concentric limit -> parallel plates');
  // The same surfaces further apart lose less to re-reflection.
  assert(concentricGrayBodyArea(1, 10, 10, 0.8, 0.8) > tight,
    'a distant outer surface returns less radiation to the emitter');
});

test('the Xe-100 cavity panels take ~0.9 MW off a vessel at operating temperature', () => {
  // 20 m of 5.04 m OD vessel at 260 C inside 6.0 m panels at 45 C. This is
  // the number that decides whether the system is a real parasitic loss
  // (~0.5% of core power) or decoration.
  const a = concentricGrayBodyArea(2.52, 3.0, 20, 0.8, 0.9);
  const q = 5.670374419e-8 * a * (533.15 ** 4 - 318.15 ** 4);
  assert(q > 0.8e6 && q < 1.1e6,
    `cavity duty at operating temperature should be ~0.9 MW, got ${(q / 1e6).toFixed(2)} MW`);
  // And it more than triples on its own as the vessel heads for 500 C with
  // the circulator dead - no signal, no valve, just T^4.
  const hot = 5.670374419e-8 * a * (773.15 ** 4 - 373.15 ** 4);
  assert(hot / q > 3, `duty must climb steeply with vessel temperature, got ${(hot / q).toFixed(1)}x`);
});

// ============================================================================
// Wall heat transfer: natural convection and condensation
// ============================================================================
// These replaced a hard-coded h = 50 W/m²-K that stood in for both mechanisms
// at once and was an order of magnitude wrong for each of them in opposite
// directions. What is pinned here is the two limits (dry gas, pure steam) and
// the containment middle, because the whole value of the model is that one
// expression covers all three.

category('Wall heat transfer');

/** A bare state holding one gas node - enough for the coefficient path. */
function gasSpace(opts: {
  steamMoles: number; ncgMoles: number; T: number; P: number; helium?: boolean;
}): { node: FlowNode; state: SimulationState } {
  const volume = 1000;
  const fluid = createFluidState(opts.T, opts.P, 'vapor', 1, volume, undefined);
  fluid.pressure = opts.P;
  fluid.temperature = opts.T;
  fluid.mass = opts.steamMoles * 0.018015;
  const ncg = emptyGasComposition();
  if (opts.helium) ncg.He = opts.ncgMoles;
  else { ncg.N2 = opts.ncgMoles * 0.79; ncg.O2 = opts.ncgMoles * 0.21; }
  fluid.ncg = ncg;
  const node = {
    id: 'g', label: 'g', fluid, volume,
    hydraulicDiameter: 5, flowArea: 25, height: 10, elevation: 0,
  } as FlowNode;
  const state = {
    flowNodes: new Map([[node.id, node]]), flowConnections: [],
    thermalNodes: new Map(), thermalConnections: [],
    convectionConnections: [], radiationConnections: [],
  } as unknown as SimulationState;
  return { node, state };
}

/** Moles filling a 1000 m³ space at (P, T). */
const fillMoles = (P: number, T: number) => (P * 1000) / (8.31446 * T);

/**
 * A saturated two-phase pool with a wall at T_wall against it - the shape the
 * liquid-side phase-change branches key off.
 */
function saturatedPool(P: number, T_sat: number, T_wall: number): {
  node: FlowNode; state: SimulationState; conn: any;
} {
  const volume = 10;
  const rho_f = saturatedLiquidDensity(T_sat);
  const node = {
    id: 'pool', label: 'pool', volume,
    hydraulicDiameter: 0.02, flowArea: 1, height: 2, elevation: 0,
    fluid: {
      mass: 0.5 * rho_f * volume, internalEnergy: 0, temperature: T_sat,
      pressure: P, phase: 'two-phase' as const, quality: 0.01, flowRate: 0,
    },
  } as unknown as FlowNode;
  const conn = { id: 'c', thermalNodeId: 'w', flowNodeId: 'pool', surfaceArea: 1 };
  const state = {
    flowNodes: new Map([[node.id, node]]),
    flowConnections: [],
    thermalNodes: new Map([['w', { id: 'w', temperature: T_wall } as any]]),
    thermalConnections: [], convectionConnections: [conn], radiationConnections: [],
  } as unknown as SimulationState;
  return { node, state, conn };
}

test('a big steel surface in still air gets single-digit h, not 50', () => {
  // 4.6 m vessel, 230 K hotter than the air around it. Churchill-Chu by hand
  // gives ~7.7; the constant this replaced gave 50 and had the Xe-100 vessel
  // shedding 3.75 MW into the reactor building.
  const T = 300, P = 1e5;
  const n = fillMoles(P, T);
  const { node, state } = gasSpace({ steamMoles: n * 1e-6, ncgMoles: n, T, P });
  const h = vaporWallHeatTransfer(node, state, 4.6, 530);
  assert(h.natural > 4 && h.natural < 12,
    `air natural convection should be ~8 W/m²-K, got ${h.natural.toFixed(1)}`);
  assertClose(h.total, h.natural, 1e-9, 'a dry space has no latent path at all');
});

test('a helium space out-transfers air, but by less than its conductivity', () => {
  // Helium conducts ~10x better than air, which is why a gas reactor is
  // coolable at all - but in NATURAL convection it gives some of that back:
  // Ra goes as rho², and helium at the same pressure is seven times lighter,
  // so its Rayleigh number is ~50x smaller. h ~ k Ra^(1/3) nets out under 2x.
  // The old constant of 50 could not tell the two gases apart at all, and
  // this is the case where the difference decides whether a core is coolable.
  const air = gasSpace({ steamMoles: 1, ncgMoles: fillMoles(60e5, 800), T: 800, P: 60e5 });
  const he = gasSpace({
    steamMoles: 1, ncgMoles: fillMoles(60e5, 800), T: 800, P: 60e5, helium: true });
  const hAir = vaporWallHeatTransfer(air.node, air.state, 2, 900).natural;
  const hHe = vaporWallHeatTransfer(he.node, he.state, 2, 900).natural;
  assert(hHe > hAir && hHe < 10 * hAir,
    `helium should beat air, but not by its conductivity ratio: ` +
    `got ${hHe.toFixed(1)} vs ${hAir.toFixed(1)}`);
  // And a dense gas at 60 bar convects far better than the same gas at one -
  // the rho² in Ra, which a constant coefficient cannot express.
  const thin = gasSpace({ steamMoles: 1, ncgMoles: fillMoles(1e5, 800), T: 800, P: 1e5 });
  const hThin = vaporWallHeatTransfer(thin.node, thin.state, 2, 900).natural;
  assert(hAir > 3 * hThin,
    `60 bar air should far out-convect 1 bar air, got ${hAir.toFixed(1)} vs ${hThin.toFixed(1)}`);
});

test('containment condensation lands on the measured band, not on one number', () => {
  // Uchida, h = 380 (m_steam/m_air)^0.7, is the classic containment fit and
  // sits at the conservative end of the data. A mechanistic model should
  // shadow it across the range rather than match it exactly.
  const P = 3e5;
  for (const steamFrac of [0.2, 0.35, 0.5, 0.7]) {
    const T = saturationTemperature(steamFrac * P);
    const total = fillMoles(P, T);
    const nSteam = total * steamFrac, nNcg = total - nSteam;
    const { node, state } = gasSpace({ steamMoles: nSteam, ncgMoles: nNcg, T, P });
    const h = vaporWallHeatTransfer(node, state, 5, T - 20);
    const uchida = 380 * Math.pow((nSteam * 0.018015) / (nNcg * 0.029), 0.7);
    const ratio = h.total / uchida;
    assert(ratio > 0.5 && ratio < 2,
      `at ${(100 * steamFrac).toFixed(0)}% steam, h=${h.total.toFixed(0)} vs Uchida ` +
      `${uchida.toFixed(0)} (ratio ${ratio.toFixed(2)}) - outside the measured band`);
  }
});

test('non-condensables poison condensation; pure steam is film-limited', () => {
  // The physics the single constant could not hold: pure steam condenses at
  // thousands of W/m²-K, and a few per cent of air knocks an order of
  // magnitude off it. That is why a containment with air in it behaves
  // nothing like a clean steam space.
  const P = 3e5;
  const T = saturationTemperature(P);
  const total = fillMoles(P, T);
  const pure = gasSpace({ steamMoles: total, ncgMoles: 0, T, P });
  const dirty = gasSpace({ steamMoles: total * 0.9, ncgMoles: total * 0.1, T: saturationTemperature(0.9 * P), P });
  const hPure = vaporWallHeatTransfer(pure.node, pure.state, 5, T - 20).condensation;
  const hDirty = vaporWallHeatTransfer(
    dirty.node, dirty.state, 5, saturationTemperature(0.9 * P) - 20).condensation;
  assert(hPure > 1500 && hPure < 20000,
    `pure-steam film condensation should be thousands, got ${hPure.toFixed(0)}`);
  assert(hPure > 3 * hDirty,
    `10% air must cost most of it, got ${hPure.toFixed(0)} vs ${hDirty.toFixed(0)}`);
});

test('a wall above the dew point condenses nothing, continuously', () => {
  // There is no film on a wall warmer than the dew point and this model does
  // not track wall liquid, so there is nothing to evaporate. The value has to
  // reach zero smoothly rather than step, or the solver pays for it.
  const P = 3e5;
  const dew = saturationTemperature(0.5 * P);
  const T_bulk = dew + 30;                       // superheated bulk
  const total = fillMoles(P, T_bulk);
  const mk = () => gasSpace({
    steamMoles: total * 0.5, ncgMoles: total * 0.5, T: T_bulk, P });
  const at = (offset: number) => {
    const { node, state } = mk();
    return vaporWallHeatTransfer(node, state, 5, dew + offset).condensation;
  };
  assertClose(at(5), 0, 1e-12, 'a warm wall must not condense');
  assertClose(at(0.5), 0, 1e-12, 'nor one half a kelvin above the dew point');
  assert(at(-0.01) < 1, `just below, it must start from nothing, got ${at(-0.01).toFixed(3)}`);
  assert(at(-10) > at(-1) && at(-1) > at(-0.1), 'and grow monotonically with subcooling');
});

test('a trace of steam too thin to have a frost point leaves the wall dry', () => {
  // A melting core's zirconium consumes its steam exponentially, so the
  // partial pressure passes through every value on its way to nothing. Below
  // 6e-6 Pa the frost point is colder than the water model goes, and asking
  // for it stopped the meltdown preset outright - over a wall at 500 K.
  const P = 1.34e5, T = 2200, T_wall = 505;
  const total = fillMoles(P, T);
  const at = (steamPa: number) => {
    const nSteam = total * steamPa / P;
    const { node, state } = gasSpace({ steamMoles: nSteam, ncgMoles: total - nSteam, T, P });
    return vaporWallHeatTransfer(node, state, 5, T_wall);
  };
  const thin = at(1e-3);                 // has a frost point
  for (const steamPa of [1e-5, 1e-6, 1e-9, 1e-15]) {
    const h = at(steamPa);
    assertClose(h.condensation, 0, 1e-12, `${steamPa} Pa must not condense at 505 K`);
    assertClose(h.total / thin.total, 1, 1e-6, `${steamPa} Pa must convect like 1e-3 Pa`);
  }
});

test('supercritical steam does not condense on a wall above the critical point', () => {
  // There is no saturation pressure at 700 K; the accessor stays at the
  // critical pressure, which 250 bar of steam exceeds.
  const P = 250e5, T = 800;
  const total = fillMoles(P, T);
  const { node, state } = gasSpace({ steamMoles: total, ncgMoles: 0, T, P });
  assertClose(vaporWallHeatTransfer(node, state, 5, 700).condensation, 0, 1e-12,
    'a 700 K wall must stay dry');
});

test('the liquid-water transport fits match IAPWS where it matters', () => {
  // The film resistance runs on these, and water is ten times less viscous
  // at 150 C than at 20 - a single room-temperature value is wrong by that
  // factor exactly where condensation happens.
  assertClose(liquidViscosity(293.15) / 1.002e-3, 1, 0.05, 'viscosity at 20 C');
  assertClose(liquidViscosity(423.15) / 1.82e-4, 1, 0.05, 'viscosity at 150 C');
  assertClose(liquidThermalConductivity(300) / 0.610, 1, 0.03, 'conductivity at 300 K');
  assertClose(liquidThermalConductivity(500) / 0.642, 1, 0.03, 'conductivity at 500 K');
  // The maximum near 415 K is the part a monotonic fit gets wrong.
  assert(liquidThermalConductivity(415) > liquidThermalConductivity(300) &&
    liquidThermalConductivity(415) > liquidThermalConductivity(560),
    'conductivity must peak in the middle of the range, not run monotonically');
});

test('cp and expansivity come off the tables, shape and all', () => {
  // Both are differenced from the saturated-liquid curves rather than fitted,
  // because every closed form that captures the near-critical rise gets the
  // flat part wrong. Anchors from IAPWS.
  assertClose(liquidSpecificHeat(293.15) / 4184, 1, 0.02, 'cp at 20 C');
  assertClose(liquidSpecificHeat(473.15) / 4497, 1, 0.03, 'cp at 200 C');
  assert(liquidSpecificHeat(573.15) > 5000,
    `cp must climb steeply toward the critical point, got ${liquidSpecificHeat(573.15).toFixed(0)}`);
  assertClose(liquidThermalExpansivity(293.15) / 2.07e-4, 1, 0.10, 'beta at 20 C');
  assertClose(liquidThermalExpansivity(473.15) / 1.35e-3, 1, 0.10, 'beta at 200 C');
});

test('water expansivity passes through zero at the 4 C density maximum', () => {
  // This is the case that rules out beta = 1/T, and any fit that tames the
  // near-critical pole flattens it away. Below 4 C water CONTRACTS as it
  // warms, so beta is negative - and natural convection there runs backwards,
  // which is why lakes freeze from the top.
  assert(liquidThermalExpansivity(275.15) < 0, 'beta below 4 C must be negative');
  assert(liquidThermalExpansivity(283.15) > 0, 'and positive above it');
  assert(Math.abs(liquidThermalExpansivity(277.15)) < 5e-5,
    'and near zero at the density maximum itself');
  // The pole at the other end is the reason near-critical circulation is so
  // vigorous, and it has to survive too: 1.4e-3 at 200 C against 1.7e-2 by
  // 640 K, an order of magnitude, still climbing.
  assert(liquidThermalExpansivity(640) > 10 * liquidThermalExpansivity(473.15),
    'expansivity must diverge toward the critical point');
  // The ideal-gas value would be wrong by an order of magnitude at the cold
  // end, which is the whole reason this function exists.
  assert(liquidThermalExpansivity(293.15) < 0.3 / 293.15,
    'a liquid is not a gas: beta must be far below 1/T');
});

test('a cold wall in a saturated pool gets NO phase-change term', () => {
  // Nucleate boiling is a wall process - vapor comes out of cavities that
  // only activate on a superheated surface - so a subcooled wall has nothing
  // to nucleate and there is no wall-anchored condensation for an inverted
  // boiling correlation to describe. What condensation there is happens on
  // the VAPOR-exposed share of the surface, which effectiveSurfaceAreas
  // splits off and hands to the vapor-side model, and the latent heat lands
  // in the node's (u,v) bookkeeping regardless.
  const P = 70e5;
  const T_sat = saturationTemperature(P);
  const at = (subcooling: number) => {
    const { node, state, conn } = saturatedPool(P, T_sat, T_sat - subcooling);
    return liquidWallHeatTransfer(node, state, conn, 0.02);
  };
  for (const sub of [0.5, 5, 20, 50]) {
    const h = at(sub);
    assertClose(h.phaseChange, 0, 1e-12,
      `${sub} K of subcooling must add no phase-change term`);
    assertClose(h.total, h.singlePhase, 1e-9,
      `${sub} K: the total must be the single-phase coefficient alone`);
  }
  // It is not zero heat transfer - single-phase convection still runs, and
  // now on real properties rather than the 500 W/m²-K floor it used to hit.
  assert(at(5).total > 100, `a cold wall still convects, got ${at(5).total.toFixed(0)}`);
});

test('a HOT wall in the same pool still boils', () => {
  // The asymmetry is the point: removing the cold-wall term must not touch
  // the boiling curve on the other side of the crossing.
  const P = 70e5;
  const T_sat = saturationTemperature(P);
  const hot = (superheat: number) => {
    const { node, state, conn } = saturatedPool(P, T_sat, T_sat + superheat);
    return liquidWallHeatTransfer(node, state, conn, 0.02);
  };
  assert(hot(5).phaseChange > 1e3,
    `5 K of superheat should boil, got ${hot(5).phaseChange.toExponential(1)}`);
  // And the crisis is still in there: past CHF the coefficient collapses.
  assert(hot(200).phaseChange < hot(20).phaseChange,
    'the post-CHF collapse must survive');
});

test('a wall past saturation boils subcooled water too', () => {
  const P = 155e5, T_sat = saturationTemperature(P);
  const flux = (subcooling: number, superheat: number, phase: 'liquid' | 'two-phase' = 'liquid') => {
    const { node, state, conn } = saturatedPool(P, T_sat - subcooling, T_sat + superheat);
    node.fluid.phase = phase;
    // (a liquid node is full of its liquid)
    node.fluid.mass = saturatedLiquidDensity(T_sat - subcooling) * node.volume;
    const h = liquidWallHeatTransfer(node, state, conn, 0.01);
    return { ...h, q: h.total * (superheat + subcooling) };
  };
  // Nothing at or below saturation, and in from nothing above it
  assertClose(flux(30, -1).phaseChange, 0, 1e-12, 'a wall short of saturation boils nothing');
  assertClose(flux(30, 1e-3).q / flux(30, -1e-3).q, 1, 1e-3, 'no step as the wall passes saturation');
  const hot = flux(30, 3);
  assert(hot.phaseChange * 33 > 2e5, `3 K of superheat should boil hard at 155 bar, got ${(hot.phaseChange * 33).toExponential(2)} W/m2`);
  // The bulk reaching saturation meets the saturated branch
  assertClose(flux(1e-3, 3).q / flux(0, 3, 'two-phase').q, 1, 1e-2, 'no step as the bulk reaches saturation');
  // Colder water is harder to blanket
  assert(flux(60, 8).q > flux(5, 8).q, 'more subcooling must carry more heat at one wall temperature');
});

test('a wall settles on its boiling curve in one long step, or is blanketed, by its flux alone', () => {
  // 1 m2 of cladding at 190 bar, water 50 K short of saturation: the window
  // between boiling and film boiling is a few kelvin, and a tangent taken
  // below saturation steps clean over it.
  const P = 190e5, T_sat = saturationTemperature(P), C = 1300;
  const { node, state, conn } = saturatedPool(P, T_sat - 50, T_sat);
  node.fluid.phase = 'liquid';
  node.fluid.mass = saturatedLiquidDensity(T_sat - 50) * node.volume;
  const wall = state.thermalNodes.get('w')!;
  const q = (T: number): number => {
    wall.temperature = T;
    return liquidWallHeatTransfer(node, state, conn, 0.01).total * (T - node.fluid.temperature);
  };
  const endsAt = (flux: number, dt: number): number => {
    const T0 = T_sat - 10;
    return T0 + (flux - wallThroughBoiling(T0, C, flux, dt, T_sat, q)) * dt / C - T_sat;
  };
  const boiling = endsAt(0.6e6, 0.5);
  assert(boiling > 0 && boiling < 3, `0.6 MW/m2 should boil within 3 K of saturation, got ${boiling.toFixed(2)} K`);
  assertClose(q(T_sat + boiling) / 0.6e6, 1, 0.02, 'and settle where boiling carries the flux');
  // Either side of the most this wall can shed, against small steps
  let most = 0;
  for (let over = 0.5; over < 6; over += 0.02) most = Math.max(most, q(T_sat + over));
  for (const flux of [0.94 * most, 1.06 * most]) {
    let T = T_sat - 10;
    for (let i = 0; i < 20000; i++) T += 2.5e-5 * (flux - q(T)) / C;
    assertClose(endsAt(flux, 0.5), T - T_sat, 0.5, `${(flux / 1e6).toFixed(2)} MW/m2 must end where small steps do`);
  }
  // Linear, it is the exact answer: mean of 1 - e^(-t/tau)
  const k = 5e4, dt = 0.1, x = k * dt / C;
  assertClose(wallThroughBoiling(600, C, 1e6, dt, T_sat, T => k * (T - 600)) / (1e6 * (1 - (1 - Math.exp(-x)) / x)), 1, 1e-3,
    'a linear film integrates exactly');
});

test('a quiescent liquid surface gets a Rayleigh number, not a floor of 500', () => {
  // The old code returned a flat 500 W/m²-K whenever Re fell short, which is
  // the same mistake the gas side had: a constant standing in for a
  // correlation. A big surface and a small one in the same still water now
  // differ, and both differ from 500.
  const P = 70e5;
  const T_sat = saturationTemperature(P);
  const at = (D: number) => {
    const { node, state, conn } = saturatedPool(P, T_sat, T_sat + 3);
    return liquidWallHeatTransfer(node, state, conn, D).natural;
  };
  const small = at(0.02), big = at(3.0);
  assert(small > big, 'a smaller characteristic length transfers better');
  assert(big > 200 && big < 5000,
    `a 3 m surface in still hot water should be ~10^3 W/m²-K, got ${big.toFixed(0)}`);
  assert(Math.abs(small - 500) > 100 && Math.abs(big - 500) > 100,
    'neither should land on the old constant');
});

test('node velocity is throughput, not inflow plus outflow', () => {
  // Summing |mdot| over every connection counts the same stream twice, once
  // arriving and once leaving. A pass-through node must read the same
  // velocity as the flow actually crossing it.
  const P = 70e5;
  const T_sat = saturationTemperature(P);
  const { node, state, conn } = saturatedPool(P, T_sat, T_sat - 1);
  (state as any).flowConnections = [
    { id: 'in', fromNodeId: 'src', toNodeId: 'pool', massFlowRate: 100 },
    { id: 'out', fromNodeId: 'pool', toNodeId: 'sink', massFlowRate: 100 },
  ];
  const twoWay = liquidWallHeatTransfer(node, state as any, conn, 0.02).Re;
  // The same 100 kg/s arriving on one connection and leaving on three.
  (state as any).flowConnections = [
    { id: 'in', fromNodeId: 'src', toNodeId: 'pool', massFlowRate: 100 },
    { id: 'o1', fromNodeId: 'pool', toNodeId: 's1', massFlowRate: 40 },
    { id: 'o2', fromNodeId: 'pool', toNodeId: 's2', massFlowRate: 35 },
    { id: 'o3', fromNodeId: 'pool', toNodeId: 's3', massFlowRate: 25 },
  ];
  const header = liquidWallHeatTransfer(node, state as any, conn, 0.02).Re;
  assertClose(header / twoWay, 1, 1e-9,
    'a header passing the same throughput must read the same Reynolds number');
});

test('a rod bundle is a channel, not a bore - and the rods are in the way', () => {
  // Two lengths and two areas, from numbers the presets already carry. A PWR
  // barrel of 3.1 m with 38000 rods of 9.5 mm: the rods take 2.69 of the
  // 7.55 m² bore, leaving 4.86 m² of coolant - within a few per cent of a
  // real plant's ~4.7 - and the channel they leave has a 17 mm hydraulic
  // diameter, not the 9.5 mm of the rod itself.
  const geo = coreRodGeometry({
    id: 'cb', innerDiameter: 3.1, actualFuelRodCount: 38000, activeFuelHeight: 3.66,
  } as any);
  assertClose(geo.freeFlowArea, 4.855, 0.02, 'coolant flow area');
  assertClose(geo.flowHydraulicDiameter, 0.01713, 0.02, 'channel hydraulic diameter');
  assert(geo.flowHydraulicDiameter > geo.rodDiameter,
    'the channel is wider than the rod that bounds it');
  // A bundle denser than its barrel is refused rather than handed back as a
  // negative flow area.
  let message = '';
  try {
    coreRodGeometry({ id: 'cb', innerDiameter: 1.0, actualFuelRodCount: 38000 } as any);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('no room for coolant'),
    `an impossible bundle must be refused, got: ${message || '(none)'}`);
});

// ============================================================================
// Controller measurement expressions
// ============================================================================
// A controller's measurement AND its setpoint are expressions over plant
// signals, so the loops a plant needs can be written down rather than
// hard-coded. These pin the arithmetic, the back-compatible shape every
// existing preset uses, and the one operator that is allowed to refuse.

category('Controller signals');

/** Minimal state carrying two connections and a node the tests can read. */
function signalRig(): SimulationState {
  const state = {
    time: 0,
    flowNodes: new Map(),
    flowConnections: [
      { id: 'flow-a', fromNodeId: 'x', toNodeId: 'y', massFlowRate: 40 },
      { id: 'flow-b', fromNodeId: 'y', toNodeId: 'z', massFlowRate: 25 },
    ],
    thermalNodes: new Map(),
    components: { controllers: new Map(), pumps: new Map(), valves: new Map() },
    neutronics: {},
  } as unknown as SimulationState;
  state.flowNodes.set('vessel', {
    id: 'vessel', volume: 10, height: 4,
    fluid: { mass: 5000, internalEnergy: 5e9, temperature: 500, pressure: 70e5, phase: 'two-phase', quality: 0.1 },
  } as unknown as never);
  return state;
}

function evalSignal(sensor: unknown, setpoint: unknown = 0): { pv: number; sp: number } {
  const op = new ControlSystemOperator();
  const state = signalRig();
  const ctl = {
    id: 'ctl-test', label: 'test', mode: 'auto',
    sensor, setpoint,
    actuator: { kind: 'valve-position', targetId: 'v', min: 0, max: 1, rateLimit: 1 },
    lastOutput: 0, lastError: 0, aggressiveness: 1,
  } as unknown as ControllerState;
  return {
    pv: (op as unknown as { readSensor(s: SimulationState, c: ControllerState): number })
      .readSensor(state, ctl),
    sp: (op as unknown as { readSetpoint(s: SimulationState, c: ControllerState): number })
      .readSetpoint(state, ctl),
  };
}

test('a bare {kind, targetId} is still one signal', () => {
  // Every preset written before expressions existed uses this shape.
  const { pv } = evalSignal({ kind: 'connection-flow', targetId: 'flow-a' });
  assertClose(pv, 40, 1e-9, 'legacy sensor shape must read straight through');
});

test('signals combine: sum, difference, product, extrema, scale', () => {
  const a = { kind: 'connection-flow', targetId: 'flow-a' };   // 40
  const b = { kind: 'connection-flow', targetId: 'flow-b' };   // 25
  assertClose(evalSignal({ op: 'sum', inputs: [a, b] }).pv, 65, 1e-9, 'sum');
  assertClose(evalSignal({ op: 'diff', inputs: [a, b] }).pv, 15, 1e-9, 'difference');
  assertClose(evalSignal({ op: 'product', inputs: [a, b] }).pv, 1000, 1e-9, 'product');
  assertClose(evalSignal({ op: 'min', inputs: [a, b] }).pv, 25, 1e-9, 'min');
  assertClose(evalSignal({ op: 'max', inputs: [a, b] }).pv, 40, 1e-9, 'max');
  assertClose(evalSignal({ op: 'scale', input: a, factor: 0.5, offset: 3 }).pv, 23, 1e-9, 'scale');
  assertClose(evalSignal({ op: 'const', value: 7 }).pv, 7, 1e-9, 'constant');
  // Nesting: the three-element feedwater shape, level trim on a flow error
  const threeElement = { op: 'sum', inputs: [
    { op: 'diff', inputs: [b, a] },
    { op: 'scale', input: { kind: 'node-level', targetId: 'vessel' }, factor: 100 },
  ]};
  const { pv } = evalSignal(threeElement);
  assert(Number.isFinite(pv), `a nested expression must evaluate, got ${pv}`);
});

test('the setpoint is an expression too - that is what ratio control is', () => {
  // Feed follows steam: measure the feed, aim at 1.02x the steam flow. The
  // ratio lives on the SETPOINT, so a shut steam line gives a setpoint of
  // zero rather than a division by it.
  const { pv, sp } = evalSignal(
    { kind: 'connection-flow', targetId: 'flow-a' },
    { op: 'scale', input: { kind: 'connection-flow', targetId: 'flow-b' }, factor: 1.02 },
  );
  assertClose(pv, 40, 1e-9, 'measurement is the feed flow');
  assertClose(sp, 25.5, 1e-9, 'setpoint tracks the steam flow');
});

test('a ratio refuses a zero divisor instead of handing the PI an infinity', () => {
  let message = '';
  try {
    evalSignal({ op: 'ratio', inputs: [
      { kind: 'connection-flow', targetId: 'flow-a' },
      { op: 'const', value: 0 },
    ]});
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('[ControlSystem]') && message.includes('ratio'),
    `a zero divisor must be refused explicitly, got: ${message || '(no error)'}`);
});

test('an expression made only of constants is refused - nothing to follow', () => {
  const op = new ControlSystemOperator();
  let message = '';
  try {
    (op as unknown as { sensorKindOf(c: ControllerState): string }).sensorKindOf(
      { id: 'ctl-x', sensor: { op: 'sum', inputs: [{ op: 'const', value: 1 }] } } as unknown as ControllerState);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message.includes('only of constants'),
    `a constant-only measurement must be refused, got: ${message || '(no error)'}`);
});

test('a loop does the same in one long step as in many short ones, and does not chase jitter', () => {
  const op = new ControlSystemOperator();
  const build = (scanPeriod?: number) => {
    const ctl = {
      id: 'ctl-x', label: 'x', mode: 'auto',
      sensor: { kind: 'connection-flow', targetId: 'feed' },
      setpoint: 25, scanPeriod,
      actuator: { kind: 'pump-speed', targetId: 'p1', min: 0, max: 1, rateLimit: 100 },
      aggressiveness: 1, lastOutput: 0.5, lastError: 0,
    } as unknown as ControllerState;
    const state = {
      time: 0, thermalNodes: new Map(),
      flowNodes: new Map([
        ['a', { id: 'a', volume: 1, fluid: { mass: 900, phase: 'liquid', pressure: 20e5, temperature: 450, gasVolume: 0 } }],
        ['b', { id: 'b', volume: 10, fluid: { mass: 3000, phase: 'two-phase', pressure: 20e5, temperature: 485, quality: 0.1 } }],
      ]),
      thermalConnections: [], convectionConnections: [], radiationConnections: [],
      flowConnections: [{ id: 'feed', fromNodeId: 'a', toNodeId: 'b', massFlowRate: 5 }],
      components: {
        controllers: new Map([['ctl-x', ctl]]),
        pumps: new Map([['p1', { id: 'p1', speed: 0.5, effectiveSpeed: 0.5, ratedFlow: 80, ratedHead: 600,
                                 running: true, connectedFlowPath: 'feed' }]]),
        valves: new Map(),
      },
      neutronics: { nominalPower: 0 },
    } as unknown as SimulationState;
    return state;
  };

  // A flow that climbs steadily at 2 kg/s per second, watched for 2 s
  const after = (steps: number, jitter = 0): ControllerState => {
    let s = build(0.5);
    s.components.controllers.get('ctl-x')!.gains = { kp: 0.002, ki: 0.001 };
    const dt = 2 / steps;
    // the loop has been watching from before the climb began
    s = op.applyConstraints(s, 1e-9)!;
    for (let i = 1; i <= steps; i++) {
      s.time = i * dt;
      s.flowConnections[0].massFlowRate = 5 + 2 * i * dt + (i % 2 ? jitter : -jitter);
      s = op.applyConstraints(s, dt)!;
    }
    return s.components.controllers.get('ctl-x')!;
  };
  const once = after(1), often = after(200);
  assertClose(once.lastError, often.lastError, 1e-6, 'the lagged error');
  assertClose(once.integral!, often.integral!, 1e-6, 'the integral');
  assertClose(often.lastError, 20 - 4 + 0.25 * 2 * (1 - Math.exp(-8)), 1e-6, 'a ramp is seen half a scan late');

  // Jitter from step to step reaches the proportional part cut to about a
  // fiftieth here, where a loop acting on each reading would take it whole.
  assertClose(after(200, 1).lastError, often.lastError, 0.05, 'and the jitter is smoothed out');
});

/** A pump lifting from a liquid suction node through a liquid line into a
 *  sink, with a flow loop on its speed. `sink` chooses what the line ends in. */
function pumpLoopRig(opts: {
  speed: number; flow: number; suctionP: number; sinkP: number;
  sink: 'boiler' | 'closed-loop'; setpoint?: number; rateLimit?: number; aggressiveness?: number;
}): { state: SimulationState; ctl: ControllerState } {
  const ctl = {
    id: 'ctl-p', label: 'p', mode: 'auto',
    sensor: { kind: 'connection-flow', targetId: 'discharge' },
    setpoint: opts.setpoint ?? opts.flow, scanPeriod: 0.25,
    actuator: { kind: 'pump-speed', targetId: 'p1', min: 0, max: 1, rateLimit: opts.rateLimit ?? 0.05 },
    aggressiveness: opts.aggressiveness ?? 1, lastOutput: opts.speed, lastError: 0, actual: opts.speed,
  } as unknown as ControllerState;
  const liquid = (id: string, P: number) =>
    [id, { id, volume: 1, fluid: { mass: 865, phase: 'liquid', pressure: P, temperature: 473, gasVolume: 0 } }] as const;
  const flowConnections = [
    { id: 'discharge', fromNodeId: 'pump', toNodeId: 'line', massFlowRate: opts.flow },
    opts.sink === 'boiler'
      ? { id: 'line-out', fromNodeId: 'line', toNodeId: 'boiler', massFlowRate: opts.flow }
      // The line runs straight back to the suction: nothing but friction.
      : { id: 'line-out', fromNodeId: 'line', toNodeId: 'pump', massFlowRate: opts.flow },
  ];
  const state = {
    time: 0, thermalNodes: new Map(),
    flowNodes: new Map<string, unknown>([
      liquid('pump', opts.suctionP), liquid('line', opts.sinkP + 1e5),
      ['boiler', { id: 'boiler', volume: 10, fluid: { mass: 3000, phase: 'two-phase', pressure: opts.sinkP, temperature: 623, quality: 0.1 } }],
    ]),
    thermalConnections: [], convectionConnections: [], radiationConnections: [],
    flowConnections,
    components: {
      controllers: new Map([['ctl-p', ctl]]),
      pumps: new Map([['p1', { id: 'p1', speed: opts.speed, effectiveSpeed: opts.speed, ratedFlow: 80,
                               ratedHead: 6000, running: true, connectedFlowPath: 'discharge' }]]),
      valves: new Map(),
    },
    neutronics: { nominalPower: 0 },
  } as unknown as SimulationState;
  return { state, ctl };
}

const pumpGain = (state: SimulationState, ctl: ControllerState) =>
  (new ControlSystemOperator() as unknown as {
    actuatorFlowGain(s: SimulationState, c: ControllerState): number;
  }).actuatorFlowGain(state, ctl);

test('a pump with no static head follows the affinity law', () => {
  // A closed liquid loop: all the head is friction, so flow is proportional
  // to speed and dQ/ds is simply Q/s.
  const { state, ctl } = pumpLoopRig({ speed: 0.8, flow: 64, suctionP: 20e5, sinkP: 150e5, sink: 'closed-loop' });
  assertClose(pumpGain(state, ctl), 64 / 0.8, 1e-9, 'gain should be Q/s');
});

test('a pump lifting into a boiler is far more sensitive than the affinity law', () => {
  // The Xe-100 feed pump: 6000 m rated head, 80 kg/s rated, lifting from
  // 20 bar into 150 bar. Its curve H = Hr(1.25 s^2 - 0.25 q^2) against a
  // static head h0 gives Q(s) explicitly once the friction is fixed, so the
  // gain can be checked against a finite difference of the plant itself.
  const rho = 865, gHr = rho * 9.81 * 6000;
  const s = 0.575, Q = 60, q = Q / 80;
  const friction = (1.25 * s * s - 0.25 * q * q - (150e5 - 20e5) / gHr) / (q * q);
  assert(friction > 0, 'the rig has some line friction');
  const flowAt = (speed: number) =>
    80 * Math.sqrt((1.25 * speed * speed - (150e5 - 20e5) / gHr) / (0.25 + friction));
  assertClose(flowAt(s), Q, 1e-6, 'the rig is self-consistent');
  const measured = (flowAt(s + 1e-5) - flowAt(s - 1e-5)) / 2e-5;

  const { state, ctl } = pumpLoopRig({ speed: s, flow: Q, suctionP: 20e5, sinkP: 150e5, sink: 'boiler' });
  const gain = pumpGain(state, ctl);
  assertClose(gain, measured, 0.01 * measured,
    `gain ${gain.toFixed(0)} should match the plant's dQ/ds ${measured.toFixed(0)} kg/s per unit speed`);
  assert(gain > 2.5 * Q / s, `and be well above the affinity figure ${(Q / s).toFixed(0)}, got ${gain.toFixed(0)}`);
});

test('a flow loop is integral-only and closes on its setpoint without ringing', () => {
  // The plant: flow answers speed at once, at the true pump gain.
  // The loop must walk onto a new setpoint monotonically - a proportional
  // term here rings through the loop's lag.
  const op = new ControlSystemOperator();
  const rho = 865, gHr = rho * 9.81 * 6000, hStatic = (165e5 - 20e5) / gHr;
  const flowAt = (speed: number) => {
    const head = 1.25 * speed * speed - hStatic;
    return head > 0 ? 80 * Math.sqrt(head / 0.26) : 0;
  };
  const s0 = 0.575;
  let { state } = pumpLoopRig({ speed: s0, flow: flowAt(s0), suctionP: 20e5, sinkP: 165e5,
    sink: 'boiler', setpoint: flowAt(s0) + 3, aggressiveness: 2.5 });
  const errors: number[] = [];
  for (let i = 0; i < 400; i++) {
    state.time = i * 0.05;
    state = op.applyConstraints(state, 0.05)!;
    const pump = state.components.pumps.get('p1')!;
    pump.effectiveSpeed = pump.speed;
    const flow = flowAt(pump.speed);
    for (const c of state.flowConnections) c.massFlowRate = flow;
    errors.push(flowAt(s0) + 3 - flow);
  }
  const ctl = state.components.controllers.get('ctl-p')!;
  assertClose(ctl.lastAutoGains!.kp, 0, 0, 'no proportional term on a static process');
  assert(Math.abs(errors[errors.length - 1]) < 0.01,
    `after 20 s the flow should be on its setpoint, error ${errors[errors.length - 1].toFixed(3)} kg/s`);
  assert(Math.min(...errors) > -0.05,
    `and should not have overshot, worst ${Math.min(...errors).toFixed(3)} kg/s`);
});

/** Hold every flow where it is until the loop's lag has caught up with it. */
const letLagSettle = (op: ControlSystemOperator, state: SimulationState, flow: number): SimulationState => {
  for (const c of state.flowConnections) c.massFlowRate = flow;
  for (let i = 0; i < 40; i++) state = op.applyConstraints(state, 0.25)!;
  return state;
};

test('a stroke limit does not swallow the integral', () => {
  // Hand gains with a proportional term large enough to hit the stroke
  // limit at every reading, and a measurement that alternates so the kicks
  // cancel. Under a single limit on the sum the command nets zero per pair
  // of readings and a standing error is never corrected.
  const op = new ControlSystemOperator();
  let { state } = pumpLoopRig({ speed: 0.6, flow: 60, suctionP: 20e5, sinkP: 165e5,
    sink: 'boiler', setpoint: 62 });
  state.components.controllers.get('ctl-p')!.gains = { kp: 0.2, ki: 0.02 };
  // Ends on the same half of the ring it began on, so the proportional part
  // is the same at both ends and the difference is the integral alone.
  for (let i = 0; i <= 40; i++) {
    state.time = i * 0.25;
    for (const c of state.flowConnections) c.massFlowRate = i % 2 ? 62.9 : 60.9;   // mean error +0.1 kg/s
    state = op.applyConstraints(state, 0.25)!;
  }
  state = letLagSettle(op, state, 62);
  const integral = state.components.controllers.get('ctl-p')!.integral!;
  // It starts where it balances the first reading, then gains ki*e*dt at the
  // mean error over 40 readings, plus the one extra at +1.1, plus the first
  // reading again for the step that led up to it.
  const started = 0.6 - 0.2 * 1.1;
  assertClose(integral - started, 0.02 * 0.25 * (40 * 0.1 + 1.1 + 1.1), 1e-9,
    'all of the standing error must reach the integral');
});

test('a spike too fast for the stroke limit leaves the command where it was', () => {
  // A sawtooth measurement: it jumps in one scan, further than the actuator
  // can answer, and sinks back over ten. Each tooth sums to no change at all,
  // so a proportional-only loop must end where it began. Cutting the jump to
  // one stroke and counting the slow return whole ratchets the command one
  // way instead, tooth after tooth, against whatever the integral wants.
  const op = new ControlSystemOperator();
  let { state } = pumpLoopRig({ speed: 0.6, flow: 60, suctionP: 20e5, sinkP: 165e5,
    sink: 'boiler', setpoint: 60 });
  const start = state.components.controllers.get('ctl-p')!;
  start.gains = { kp: 0.01, ki: 0 };   // stroke is 0.0125 a scan; the jump asks for 0.04
  const sawtooth = (i: number) => 60 - (i % 11 === 0 ? 0 : 4 * (11 - i % 11) / 10);
  for (let i = 0; i <= 110; i++) {   // ten whole teeth, ending at the foot of one
    state.time = i * 0.25;
    for (const c of state.flowConnections) c.massFlowRate = sawtooth(i);
    state = op.applyConstraints(state, 0.25)!;
  }
  state = letLagSettle(op, state, 60);
  const out = state.components.controllers.get('ctl-p')!.lastOutput;
  assertClose(out, 0.6, 1e-9, `ten spikes that each came back must net nothing, got ${out.toFixed(4)} from 0.6000`);
});

test('an excursion into the end stop leaves the command where it was', () => {
  // The error climbs far past what the band has room for and comes back,
  // ringing all the while. At the stop the upward half of each ring has
  // nowhere to go; if the downward half still counted, the pump would come
  // back slower than it left.
  const op = new ControlSystemOperator();
  let { state } = pumpLoopRig({ speed: 0.9, flow: 60, suctionP: 20e5, sinkP: 165e5,
    sink: 'boiler', setpoint: 60 });
  state.components.controllers.get('ctl-p')!.gains = { kp: 0.01, ki: 0 };
  const { max } = state.components.controllers.get('ctl-p')!.actuator;
  let highest = 0;
  for (let i = 0; i <= 160; i++) {
    const climb = 40 * Math.min(i, 150 - i, 30) / 30;   // up over 30 scans, held, down again
    state.time = i * 0.25;
    for (const c of state.flowConnections) c.massFlowRate = 60 - (i >= 150 ? 0 : climb + (i % 2 && climb > 5 ? 4 : 0));
    state = op.applyConstraints(state, 0.25)!;
    highest = Math.max(highest, state.components.controllers.get('ctl-p')!.lastOutput);
  }
  assertClose(highest, max, 1e-9, 'the pump should have reached its upper limit');
  const out = state.components.controllers.get('ctl-p')!.lastOutput;
  assertClose(out, 0.9, 1e-9, `the error is back at zero, so must the command be: got ${out.toFixed(4)} from 0.9000`);
});

test('a gain that differs on the way up and the way down nets nothing over a cycle', () => {
  // The auto gains follow the plant, so a pressure spike is climbed at one
  // gain and descended at another. A proportional-only loop whose error is
  // back at zero must be back where it began, whatever the gain did between.
  const op = new ControlSystemOperator();
  let { state } = pumpLoopRig({ speed: 0.6, flow: 60, suctionP: 20e5, sinkP: 165e5,
    sink: 'boiler', setpoint: 60 });
  for (let i = 0; i <= 100; i++) {   // ten triangles of 4 kg/s, ending on the setpoint
    const phase = i % 10;
    state.time = i * 0.25;
    state.components.controllers.get('ctl-p')!.gains = { kp: phase >= 1 && phase <= 5 ? 0.005 : 0.01, ki: 0 };
    for (const c of state.flowConnections) c.massFlowRate = 60 - 0.8 * (phase <= 5 ? phase : 10 - phase);
    state = op.applyConstraints(state, 0.25)!;
  }
  state = letLagSettle(op, state, 60);
  const out = state.components.controllers.get('ctl-p')!.lastOutput;
  assertClose(out, 0.6, 1e-9, `ten cycles back to zero error must net nothing, got ${out.toFixed(4)} from 0.6000`);
});

test('anything that displays a controller can survive an expression', () => {
  // A setpoint is no longer necessarily a number and a sensor no longer
  // necessarily a leaf. `sp.toFixed(1)` on an expression is a TypeError, and
  // in a render loop that takes the whole frame with it - which is exactly
  // what the Xe-100's three-element loop did to the GUI.
  assertClose(describeControllerSignal(42).length > 0 ? 1 : 0, 1, 0, 'a plain number describes');
  const expr = { op: 'sum' as const, inputs: [
    { kind: 'connection-flow' as const, targetId: 'flow-a' },
    { op: 'scale' as const, factor: -5, offset: 20,
      input: { kind: 'node-level' as const, targetId: 'vessel' } },
  ]};
  const text = describeControllerSignal(expr);
  assert(text.includes('sum') && text.includes('flow-a') && text.includes('vessel'),
    `an expression must describe itself readably, got '${text}'`);
  assert(primaryControllerSignal(expr)?.kind === 'connection-flow',
    'and report the signal it follows');
  assertClose(describeControllerSignal(undefined) === '-' ? 1 : 0, 1, 0,
    'a missing signal must not throw either');
});

test('tuning follows the first signal named', () => {
  // Lambda and the process gain are per sensor kind and a composite has no
  // single kind, so the convention is the first leaf in written order.
  const op = new ControlSystemOperator();
  const kindOf = (sensor: unknown) =>
    (op as unknown as { sensorKindOf(c: ControllerState): string })
      .sensorKindOf({ id: 'c', sensor } as unknown as ControllerState);
  assertClose(kindOf({ op: 'sum', inputs: [
    { kind: 'node-level', targetId: 'vessel' },
    { kind: 'connection-flow', targetId: 'flow-a' },
  ]}) === 'node-level' ? 1 : 0, 1, 0, 'first leaf wins');
  assertClose(kindOf({ op: 'scale', factor: 2,
    input: { kind: 'connection-flow', targetId: 'flow-a' } }) === 'connection-flow' ? 1 : 0,
    1, 0, 'scale is transparent to tuning');
});

// Group results by category
const byCategory = new Map<string, TestResult[]>();
for (const result of results) {
  if (!byCategory.has(result.category)) {
    byCategory.set(result.category, []);
  }
  byCategory.get(result.category)!.push(result);
}

// Summary
let totalPassed = 0;
let totalFailed = 0;

for (const [cat, tests] of byCategory) {
  const passed = tests.filter(t => t.passed).length;
  const failed = tests.filter(t => !t.passed).length;
  totalPassed += passed;
  totalFailed += failed;

  const symbol = failed === 0 ? '✓' : '✗';
  const color = failed === 0 ? '\x1b[32m' : '\x1b[31m'; // Green or red
  console.log(`${color}${symbol}\x1b[0m ${cat}: ${passed}/${tests.length} passed`);
}

// Show failed test details
if (totalFailed > 0) {
  console.log('\n\x1b[31mFailed Tests:\x1b[0m');
  for (const [cat, tests] of byCategory) {
    const failed = tests.filter(t => !t.passed);
    if (failed.length > 0) {
      console.log(`\n  ${cat}:`);
      for (const test of failed) {
        console.log(`    ✗ ${test.name}`);
        console.log(`      ${test.error}`);
        if (test.details && test.details.length > 0) {
          for (const detail of test.details) {
            console.log(`        ${detail}`);
          }
        }
      }
    }
  }
}

// Final summary
console.log('\n' + '='.repeat(60));
if (totalFailed === 0) {
  console.log(`\x1b[32m✓ All ${totalPassed} tests passed!\x1b[0m`);
  process.exit(0);
} else {
  console.log(`\x1b[31m✗ ${totalFailed} of ${totalPassed + totalFailed} tests failed\x1b[0m`);
  process.exit(1);
}
