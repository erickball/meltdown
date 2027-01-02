import { traceRating } from './trace-heating';
import { checkRodBanks, corePoints, criticalPosition, holdPrecursors, regionMesh, rodCurve, rodsWorth, rodWorthCurve, shareOutPower, solveRegions, sourceDriven } from './operators/region-neutronics';
import { EXCHANGER_ZONES } from './operators/sectioned-exchanger';
import { startLayers } from './operators/vessel-layers';
import { coolantById, WATER } from './coolant';
import { checkCoolants } from './plant-coolants';
import { initScenarioState } from './scenario';
import { createReleaseLog } from './release-log';
import { BOOTH_GAP, coreInventory, CORE_MOL_PER_W, fpAerosolMass } from './fission-products';
import { buildElectricalState, solveElectrical } from './electrical';
import { COOLING_WATER_HEAD, MOTOR_PUMP_EFFICIENCY } from './electrical-rules';
import { buildingRooms, roomAt, type BuildingRoom } from './building-rooms';
/**
 * Simulation State Factory
 *
 * Creates initial simulation states for different reactor configurations.
 * This bridges the gap between the visual plant layout and the simulation model.
 */

import {
  SimulationState,
  ThermalNode,
  WallSectionState,
  FlowNode,
  FlowConnection,
  FluidState,
  NeutronicsState,
  PumpState,
  ValveState,
  BurstState,
  DEFAULT_BURST_CONFIG,
} from './types';
import { createFluidState, NcgPartialPressures } from './operators';
import { compressorHead } from './operators/compressor';
import { DECAY_HEAT_GROUPS, connectionDrawStream } from './operators/rate-operators';
import {
  GAS_PROPERTIES, GasSpecies, emptyGasComposition, createGasComposition,
  scaleComposition, totalMass as ncgTotalMass,
} from './gas-properties';
import { deriveNeutronics, deriveControlRodWorth, LatticeParams } from './lattice';
import { coolantOf } from './coolant';
import { addRodDrives, coreStretch, METAL_ROUND_CORE, STEEL_ROUND_CORE, type CoreExpansion } from './operators/core-expansion';
import { STEEL_PIN_PRESSURE } from './operators/steel-pins';
import { fuelDensity, fuelMakeupOf, fuelSolid, KERNEL_PACKING, ownNeutrons } from './fuel-makeup';
import {
  computeReactivityComponents, IRRADIATED_FUEL_SOURCE_PER_KG_HM,
  DEFAULT_STARTUP_SOURCE_RATE, normalizedNeutronSource, massWeightedTemp, coreCoolantAggregate,
} from './operators/neutronics';
import { CONCRETE_DENSITY } from './operators/mcci';
import { RACK_SECTIONS, rackCladId, rackPelletsId } from './rack-sections';
import { addPoolStructure, poolCoverFace } from './pool-structure';
import { OXIDIZED_CLAD_EMISSIVITY } from './operators/rod-axial-heat';
import {
  coreGrid, coreCells, coreFuelState, coreSolidNodes, ringMidRadiusFraction, type CoreGrid,
} from './core-grid';
import { segmentReflector } from './core-reflector';
import { pebbleBedPassage, rodBundlePassage, pebbleLevelPath,
  coreCellThermalNodes, wireCoreCellHeatPaths, splitCoreGasNodes,
  coreBarrelPortNodeId, coreLevelBase, coreLevelCuts, coreStartProfile, type CoreStartProfile,
} from './core-cells';
import {
  PEBBLE_BED_VOID_FRACTION, heapShellCount, heapShellScale,
} from './operators/pebble-spill';
import { resolveMaterial, thermalMaterialOf, MATERIALS, type StructuralMaterial } from './materials';
import {
  solidSpecificHeat, solidThermalConductivity, solidNodeProperties, SOLID_DENSITY, fuelMelting,
  defaultFuelGap, type FuelGap, type SolidMaterial,
  wallSegmentThicknesses, type FuelSolid,
} from './solid-properties';
import { openBuilding } from './building-leakage';
import { designStress, designCodeFor, jointEfficiency, componentWall, hxShellWall, hxTubeWall, crossVesselInsulation, buildingWalls, buildingSpecOf, roundBuildingCollapse, shellBucklingPressure, buildingBurstFace, buildingWallDensity, floorSlabStrength, DEFAULT_BASEMAT_THICKNESS } from './wall-sizing';
import { lowerHeadBoundary, lowerHeadBoundaryId, DEFAULT_PENETRATION_DIAMETER, PENETRATION_MATERIAL, WELD_DEPTH } from './operators/lower-head';
import { NBG_18, A3_3, packedPebbleLoss, reflectorConductivity } from './graphite';
import { pebbleChutesOf } from '../pebble-chute';
import { gammaShellShares, type GammaShell } from './gamma-deposition';
import { DEFAULT_TRISO_DEFECT_FRACTION, DEFAULT_TRISO_KERNEL } from './triso';
import { saturationTemperature, saturationPressure } from './water-properties';
import {
  saturationAtP,
  marchLiquidStreams, economizerOverlaps, liquidProfileAtShift,
  boilingMeanVolume, boilingMeanQuality, superheatedStateAtPT,
  tubeBoilingSuperheatForFlux, tubeSubcooledBoilingFilm,
  tempOfSubcooledU, liquidEnergyOfH,
  buildSteamIsobar, isobarAt, isobarTempAtH, isobarTempAtU,
  otsgZoneOverlaps, OTSG_METAL_ZONES,
} from './otsg';
import { tubeSinglePhaseFilm } from './operators/otsg-operator';
import { waterThermalConductivity } from './steam-transport';
import * as Water from './water-properties';
import { connectionFlowArea, unstatedConnectionLength } from '../construction/unstated-connection';
import { recombinerCapacity, CATALYST_BOTTOM, CATALYST_HEIGHT } from '../recombiner-geometry';
import { catalystConvectionId, catalystNodeId, CATALYST_AREA, CATALYST_MASS } from './operators/recombiner';
import { iceCondenserPortKind, iceCondenserSizes } from '../ice-condenser-geometry';
import {
  iceConvectionId, iceFaceConductance, iceLevelNodeId, iceNodeId, ICE_LATTICE_LOSS, ICE_LEVELS, ICE_MELTING_POINT, ICE_ROUGHNESS, ICE_SPECIFIC_HEAT,
} from './operators/ice-bed';
import { jetPumpAreas, jetPumpPortElevation, jetPumpPortKind, jetPumpVolume } from '../jet-pump-geometry';
import { separatorFlowArea, separatorOpening, separatorPortKind, separatorVolume } from '../separator-geometry';
import { PlantState, IceCondenserComponent, PoolComponent, PlantComponent, Connection, AmbientSettings, ReactorVesselComponent, CoreBarrelComponent, RadiantSurface,
  PumpComponent, PipeComponent, HeatExchangerComponent, TurbineGeneratorComponent, ValveComponent, pumpMotorElevation, pumpVisualHeight, valveVisualHeight,
  COOLING_WATER_PUMP_RPM, DEFAULT_PUMP_MOTOR_ELEVATION, DEFAULT_PUMP_RPM, TURBINE_DRIVEN_PUMP_RPM,
  type CondenserComponent } from '../types';
import { describeControllerSignal } from './operators/control-system';
import { checkTripTargets, tripLogicState } from './trip-logic';
import { reactorVolumes, barrelHeightFromGaps, coreCylinder, barrelBore } from '../reactor-geometry';
import { hxIsVertical, hxBundleCount, hxTubeNodeId, hxTubeMetalId, hxTubeZoneId, hxBundleIndexFromPortId,
  hxTubeLength, hxTubeInnerDiameter, helicalTubeBank, tubeBankMinFlowArea,
  hxTubeVolumes, hxShellDiameter, hxBundleHeight, hxShellSideVolume, hxMigrateTubeCount,
  tubeBankRowLossCoefficient } from './hx-bundles';
import { assignFlowConnectionIds } from './connection-ids';
import { STRENGTH_SCATTER_SIGMA_LN, fractionWeakerThan, tubeStrengthFactor } from './tube-strength';
import {
  TURBINE_ISENTROPIC_EFFICIENCY, DEFAULT_DEGREE_OF_REACTION, DEFAULT_GENERATOR_POLES,
  DEFAULT_GRID_FREQUENCY_HZ, synchronousRpm, optimumBladeSpeedRatio, optimumBladeDiameter,
  defaultBladeRows, bladeSpeed, bladeSpeedFactor,
} from './turbine-efficiency';
import { expandStream, streamIsentropicDrop } from './turbine-expansion';
import { runsAgainstPump } from '../construction/connection-orientation';
import { terrainHeightAt, buildTerrainModel } from './terrain';
import type { TerrainSpec } from '../terrain-types';
import { createSurfaceWaterState } from './operators/surface-water';
import { streamCriticalFlow, NOZZLE_DISCHARGE_COEFF, nodePortElevation, nodeBulkDensity, drawAtEnd } from './operators/connection-hydraulics';
import { addCorePlate } from './operators/core-plate';
import { PIN_PRESSURE_SHARE } from './operators/rod-burst';
import { ROUGHNESS_DRAWN_TUBING, type FrictionPassage } from './pipe-friction';
import { rodCellFoot, rodLevelFluid, rodLevelPath, wireRodCells, bundleRadialPath } from './core-rods';
import { collapseInlineValves } from './collapse-valves';
import { bundleRadiatingArea, divideWall, wallCuts } from './wall-sections';
import { EM_EFFICIENCY, EM_FIELD_TIME, pumpDischargePaths, pumpInertiaTime } from './operators/pump-curve';

// Minimum steam pressure to keep water above freezing (at 1°C = 274.15 K)
const MIN_STEAM_PRESSURE_PA = saturationPressure(274.15); // ~657 Pa

/**
 * Pa - the pressure a part's water starts at. A part full of vapour has what
 * it states, however little: dry helium carries a few pascals of steam. It is
 * liquid that needs enough pressure over it to start above freezing.
 */
function startingPressure(fluid: { pressure?: number; phase?: string } | undefined, unstated: number): number {
  const stated = fluid?.pressure ?? unstated;
  return fluid?.phase === 'vapor' && stated > 0 ? stated : Math.max(stated, MIN_STEAM_PRESSURE_PA);
}

/**
 * Simple seeded pseudo-random number generator (mulberry32).
 * Returns a function that generates deterministic random numbers in [0, 1).
 */
function createSeededRandom(seed: number): () => number {
  return function() {
    let t = seed += 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Global random function - can be seeded for deterministic mode
let simulationRandom: () => number = Math.random;

/**
 * Set deterministic mode for simulation creation.
 * When seed is provided, all random values will be deterministic.
 * When seed is undefined, uses Math.random (non-deterministic).
 */
export function setSimulationRandomSeed(seed?: number): void {
  if (seed !== undefined) {
    simulationRandom = createSeededRandom(seed);
  } else {
    simulationRandom = Math.random;
  }
}

/**
 * Create an empty simulation state
 */
export function createSimulationState(): SimulationState {
  return {
    time: 0,
    thermalNodes: new Map(),
    flowNodes: new Map(),
    thermalConnections: [],
    convectionConnections: [],
    flowConnections: [],
    neutronics: createDefaultNeutronics(),
    components: {
      pumps: new Map(),
      valves: new Map(),
      checkValves: new Map(),
      controllers: new Map(),
    },
  };
}

/**
 * Create default neutronics state - disabled (no core)
 */
function createDefaultNeutronics(): NeutronicsState {
  return {
    // No core linked - neutronics disabled
    coreId: null,
    fuelNodeId: null,
    coolantNodeId: null,

    power: 0,
    nominalPower: 0, // No nominal power without a core

    reactivity: 0,
    promptNeutronLifetime: 2e-5, // a light-water core's
    delayedNeutronFraction: 0.0065, // β for U-235

    precursorConcentration: 0,
    precursorDecayConstant: 0.08, // Effective λ

    // Reactivity feedback coefficients (typical LWR values)
    fuelTempCoeff: -2.5e-5,      // -2.5 pcm/K (Doppler)
    coolantTempCoeff: -1e-5,      // -1 pcm/K
    coolantDensityCoeff: 0.001,  // Void coefficient

    refFuelTemp: 600,     // K - reference temperature
    refCoolantTemp: 520,  // K
    refCoolantDensity: 750, // kg/m³

    controlRodPosition: 0, // Fully inserted (safe default)
    controlRodWorth: 0.05,   // 5000 pcm total worth

    decayHeatPools: DECAY_HEAT_GROUPS.map(() => 0), // no operating history
    scrammed: false,
    scramTime: -1,
    scramReason: '',
    reactivityBreakdown: {
      excess: 0,
      controlRods: 0,
      doppler: 0,
      coolantTemp: 0,
      coolantDensity: 0,
    },
    diagnostics: {
      fuelTemp: 600,
      coolantTemp: 520,
      coolantDensity: 750,
    },
  };
}

/**
 * OBSOLETE: Demo reactor with hardcoded node IDs.
 * Use createSimulationFromPlant() with user-constructed plants instead.
 */
export function createDemoReactor(): SimulationState {
  throw new Error('createDemoReactor is OBSOLETE. Use createSimulationFromPlant() instead.');
  /* Unreachable code - preserved for reference
  const state = createSimulationState();

  // =========================================================================
  // THERMAL NODES (Solid structures)
  // =========================================================================

  // Fuel (lumped as single node for simplicity)
  const fuel: ThermalNode = {
    id: 'fuel',
    label: 'Fuel (UO2)',
    temperature: 900, // K - typical centerline
    mass: 80000, // kg of UO2
    specificHeat: 300, // J/kg-K for UO2
    thermalConductivity: 3, // W/m-K (decreases with temp, but simplified)
    characteristicLength: 0.005, // m - pellet radius
    surfaceArea: 5000, // m² - total fuel surface area
    heatGeneration: 1000e6, // W - set by neutronics
    maxTemperature: 2800, // K - fuel melting point
  };
  state.thermalNodes.set(fuel.id, fuel);

  // Cladding
  const clad: ThermalNode = {
    id: 'clad',
    label: 'Cladding (Zircaloy)',
    temperature: 620, // K
    mass: 25000, // kg
    specificHeat: 330, // J/kg-K
    thermalConductivity: 16, // W/m-K
    characteristicLength: 0.0006, // m - clad thickness
    surfaceArea: 5000, // m²
    heatGeneration: 0,
    maxTemperature: 1500, // K - before significant oxidation
  };
  state.thermalNodes.set(clad.id, clad);

  // Reactor vessel wall (lower portion near core)
  const vesselWall: ThermalNode = {
    id: 'vessel-wall',
    label: 'Reactor Vessel Wall',
    temperature: 560, // K
    mass: 200000, // kg - massive steel structure
    specificHeat: 500, // J/kg-K for steel
    thermalConductivity: 40, // W/m-K
    characteristicLength: 0.2, // m - wall thickness
    surfaceArea: 100, // m²
    heatGeneration: 0,
    maxTemperature: 800, // K - creep limit
  };
  state.thermalNodes.set(vesselWall.id, vesselWall);

  // Steam generator tubes (primary side structure)
  const sgTubes: ThermalNode = {
    id: 'sg-tubes',
    label: 'Steam Generator Tubes',
    temperature: 570, // K
    mass: 50000, // kg
    specificHeat: 500, // J/kg-K
    thermalConductivity: 20, // W/m-K
    characteristicLength: 0.001, // m - tube wall thickness
    surfaceArea: 10000, // m² - lots of tubes!
    heatGeneration: 0,
    maxTemperature: 900, // K
  };
  state.thermalNodes.set(sgTubes.id, sgTubes);

  // =========================================================================
  // FLOW NODES (Fluid volumes)
  // =========================================================================

  // Using createFluidState to properly initialize mass and internalEnergy
  // from temperature, pressure, phase, quality, and volume.
  // This ensures thermodynamic consistency from the start.
  //
  // HYDROSTATIC EQUILIBRIUM:
  // For zero initial ΔPfb, the pressure at each liquid node must equal
  // P_base, which is derived from the pressurizer via hydrostatic adjustment.
  // The pressurizer sets the system pressure (two-phase at saturation).
  //
  // P_base(node) = P_prz - ρ * g * (elevation_node - elevation_prz)
  //
  // Note: Since pressurizer is higher than most nodes, and ρ*g*Δh is positive
  // when Δh is negative (going down), nodes below the pressurizer have
  // HIGHER P_base than the pressurizer.
  //
  // Temperatures are chosen to give a typical temperature profile:
  // - Core outlet (hot leg): ~325°C (highest)
  // - Core inlet (cold leg): ~290°C
  // - SG outlet (cold leg side): similar to cold leg

  // Pressurizer sets the system pressure reference
  const P_prz = 15.0e6; // Pa (150 bar) - saturation at ~342°C
  const elev_prz = 10; // m
  const g = 9.81;
  // Use approximate liquid density for hydrostatic calculation (~700 kg/m³ at these temps)
  const rho_hydro = 700;

  // Calculate P_base for each node based on hydrostatic equilibrium
  const elevations = {
    'core-coolant': 0,
    'hot-leg': 2,
    'sg-primary': 5,
    'cold-leg': 2,
  };

  function P_base_at(elevation: number): number {
    // P = P_prz + ρ*g*(elev_prz - elevation)
    // Going down (lower elevation) increases pressure
    return P_prz + rho_hydro * g * (elev_prz - elevation);
  }

  // Core coolant - at elevation 0, so P_base ≈ 150 + 0.69 ≈ 150.7 bar
  const coreVolume = 25; // m³
  const coreHeight = 4; // m - active fuel height
  const P_core = P_base_at(elevations['core-coolant']);
  const coreCoolant: FlowNode = {
    id: 'core-coolant',
    label: 'Core Coolant Channel',
    fluid: createFluidState(590, P_core, 'liquid', 0, coreVolume),
    volume: coreVolume,
    hydraulicDiameter: 0.012, // m
    flowArea: 4, // m²
    elevation: elevations['core-coolant'],
    height: coreHeight, // m - vertical extent for liquid level calculation
  };
  state.flowNodes.set(coreCoolant.id, coreCoolant);

  // Hot leg - at elevation 2m, P_base ≈ 150 + 0.55 ≈ 150.5 bar
  const hotLegVolume = 4; // m³
  const P_hotleg = P_base_at(elevations['hot-leg']);
  const hotLeg: FlowNode = {
    id: 'hot-leg',
    label: 'Hot Leg',
    fluid: createFluidState(598, P_hotleg, 'liquid', 0, hotLegVolume),
    volume: hotLegVolume,
    hydraulicDiameter: 0.7, // m - large pipe
    flowArea: 0.4, // m²
    elevation: elevations['hot-leg'],
  };
  state.flowNodes.set(hotLeg.id, hotLeg);

  // Steam generator primary side - at elevation 5m, P_base ≈ 150 + 0.34 ≈ 150.3 bar
  const sgPrimaryVolume = 15; // m³
  const P_sg = P_base_at(elevations['sg-primary']);
  const sgPrimary: FlowNode = {
    id: 'sg-primary',
    label: 'SG Primary Side',
    fluid: createFluidState(575, P_sg, 'liquid', 0, sgPrimaryVolume),
    volume: sgPrimaryVolume,
    hydraulicDiameter: 0.02, // m - tube ID
    flowArea: 2, // m²
    elevation: elevations['sg-primary'],
  };
  state.flowNodes.set(sgPrimary.id, sgPrimary);

  // Cold leg - at elevation 2m, same P_base as hot leg
  const coldLegVolume = 4; // m³
  const P_coldleg = P_base_at(elevations['cold-leg']);
  const coldLeg: FlowNode = {
    id: 'cold-leg',
    label: 'Cold Leg',
    fluid: createFluidState(565, P_coldleg, 'liquid', 0, coldLegVolume),
    volume: coldLegVolume,
    hydraulicDiameter: 0.7, // m
    flowArea: 0.4, // m²
    elevation: elevations['cold-leg'],
  };
  state.flowNodes.set(coldLeg.id, coldLeg);

  // Pressurizer - two-phase at saturation
  // Use exact saturation temperature from steam tables for consistency
  const T_prz = saturationTemperature(P_prz);
  const przVolume = 30; // m³
  const pressurizer: FlowNode = {
    id: 'pressurizer',
    label: 'Pressurizer',
    fluid: createFluidState(T_prz, P_prz, 'two-phase', 0.5, przVolume),
    volume: przVolume,
    hydraulicDiameter: 2, // m
    flowArea: 3, // m²
    elevation: elev_prz,
  };
  state.flowNodes.set(pressurizer.id, pressurizer);

  // =========================================================================
  // SECONDARY SIDE FLOW NODES
  // =========================================================================
  // Steam generator secondary side (boiling at ~55 bar)
  // This is where steam is generated for the turbine
  const P_sg_sec = 5.5e6; // Pa - 55 bar
  const T_sg_sec = saturationTemperature(P_sg_sec);
  const sgSecVolume = 50; // m³
  const sgSecondaryHeight = 10; // m - vertical height of SG secondary side
  const sgSecondary: FlowNode = {
    id: 'sg-secondary',
    label: 'SG Secondary Side',
    fluid: createFluidState(T_sg_sec, P_sg_sec, 'two-phase', 0.03, sgSecVolume),
    volume: sgSecVolume,
    hydraulicDiameter: 0.1, // m
    flowArea: 5, // m²
    elevation: 5, // m
    height: sgSecondaryHeight, // m - vertical extent for liquid level calculation
  };
  state.flowNodes.set(sgSecondary.id, sgSecondary);

  // Turbine inlet - superheated/saturated steam from SG
  // Steam leaves SG at ~55 bar, enters turbine (use same T as SG secondary)
  const turbineInletVolume = 10; // m³
  const turbineInlet: FlowNode = {
    id: 'turbine-inlet',
    label: 'Turbine Inlet',
    fluid: createFluidState(T_sg_sec, P_sg_sec, 'vapor', 0, turbineInletVolume),
    volume: turbineInletVolume,
    hydraulicDiameter: 0.5, // m - large steam pipe
    flowArea: 0.2, // m²
    elevation: 5, // m - same level as SG top
  };
  state.flowNodes.set(turbineInlet.id, turbineInlet);

  // Turbine outlet - wet steam exhausting to condenser
  // At lower pressure after expansion (~1 bar for now, not full vacuum)
  const P_condenser = 1e5; // Pa - 1 bar
  const T_condenser = saturationTemperature(P_condenser);
  const turbineOutletVolume = 50; // m³ - large due to low density
  const turbineOutlet: FlowNode = {
    id: 'turbine-outlet',
    label: 'Turbine Outlet',
    fluid: createFluidState(T_condenser, P_condenser, 'two-phase', 0.9, turbineOutletVolume),
    volume: turbineOutletVolume,
    hydraulicDiameter: 2, // m - very large exhaust
    flowArea: 3, // m²
    elevation: 0, // m - ground level
  };
  state.flowNodes.set(turbineOutlet.id, turbineOutlet);

  // Condenser - steam condenses to saturated liquid
  // Using ~1 bar (not full vacuum) to avoid edge of steam table data
  const condenserVolume = 100; // m³ - large shell-and-tube HX
  const condenser: FlowNode = {
    id: 'condenser',
    label: 'Main Condenser',
    // Low pressure two-phase, mostly liquid (use same T/P as turbine outlet)
    fluid: createFluidState(T_condenser, P_condenser, 'two-phase', 0.1, condenserVolume),
    volume: condenserVolume,
    hydraulicDiameter: 0.02, // m - tubes
    flowArea: 2, // m²
    elevation: -2, // m - below ground level (in basement)
  };
  state.flowNodes.set(condenser.id, condenser);

  // Feedwater - subcooled liquid pumped back to SG
  // Feedwater is heated slightly by condensate pumps and feedwater heaters
  // but still subcooled relative to SG pressure
  const feedwaterVolume = 20; // m³ - piping and small heaters
  const feedwater: FlowNode = {
    id: 'feedwater',
    label: 'Feedwater',
    // Subcooled liquid at SG pressure (~55 bar), temp ~450K (below saturation ~545K)
    fluid: createFluidState(450, 5.5e6, 'liquid', 0, feedwaterVolume),
    volume: feedwaterVolume,
    hydraulicDiameter: 0.3, // m - feedwater piping
    flowArea: 0.07, // m²
    elevation: 0, // m - ground level
  };
  state.flowNodes.set(feedwater.id, feedwater);

  // =========================================================================
  // THERMAL CONNECTIONS (Conduction between solids)
  // =========================================================================

  // Fuel to cladding (through gap)
  state.thermalConnections.push({
    id: 'fuel-clad',
    fromNodeId: 'fuel',
    toNodeId: 'clad',
    // Conductance = k * A / L
    // For 1 GW power and ~300K fuel-to-clad ΔT, need ~3e6 W/K
    // k_UO2 ≈ 3 W/m-K, A ≈ 5000 m², effective path ≈ 0.005m
    conductance: 3000000, // W/K - fuel to cladding
  });

  // =========================================================================
  // CONVECTION CONNECTIONS (Heat transfer to fluids)
  // =========================================================================

  // Cladding to core coolant
  // Fuel rods span the full core height
  state.convectionConnections.push({
    id: 'clad-coolant',
    thermalNodeId: 'clad',
    flowNodeId: 'core-coolant',
    surfaceArea: 5000, // m²
    tubeBottomElevation: 0, // m - rods start at bottom of coolant channel
    tubeHeight: coreHeight, // m - rods span full active height
  });

  // SG tubes to primary coolant
  state.convectionConnections.push({
    id: 'sg-tube-primary',
    thermalNodeId: 'sg-tubes',
    flowNodeId: 'sg-primary',
    surfaceArea: 5000, // m² (tube inner surface)
  });

  // SG tubes to secondary (boiling) side
  // Tubes extend through most of the SG height, starting just above the bottom
  state.convectionConnections.push({
    id: 'sg-tube-secondary',
    thermalNodeId: 'sg-tubes',
    flowNodeId: 'sg-secondary',
    surfaceArea: 5500, // m² (tube outer surface)
    tubeBottomElevation: 0.5, // m - tubes start slightly above bottom
    tubeHeight: sgSecondaryHeight - 1.5, // m - tubes extend to near top (leaving steam space)
  });

  // Vessel wall to cold leg (simplified)
  state.convectionConnections.push({
    id: 'vessel-coolant',
    thermalNodeId: 'vessel-wall',
    flowNodeId: 'cold-leg',
    surfaceArea: 50, // m²
  });

  // =========================================================================
  // FLOW CONNECTIONS (Fluid paths)
  // =========================================================================

  // Initialize with zero flow - pump will ramp up over first 5 seconds
  // This allows initial conditions to stabilize before flow starts

  // Core to hot leg
  state.flowConnections.push({
    id: 'flow-core-hotleg',
    fromNodeId: 'core-coolant',
    toNodeId: 'hot-leg',
    flowArea: 0.4,
    hydraulicDiameter: 0.7,
    length: 2,
    elevation: -2, // Negative = going UP = gravity opposes forward flow
    resistanceCoeff: 2,
    massFlowRate: 0, // Start at zero, pump ramps up
    inertance: 2 / 0.4, // length / flowArea = 5 m⁻¹
  });

  // Hot leg to SG
  state.flowConnections.push({
    id: 'flow-hotleg-sg',
    fromNodeId: 'hot-leg',
    toNodeId: 'sg-primary',
    flowArea: 0.4,
    hydraulicDiameter: 0.7,
    length: 5,
    elevation: -3, // Negative = going UP = gravity opposes forward flow
    resistanceCoeff: 3,
    massFlowRate: 0, // Start at zero, pump ramps up
    inertance: 5 / 0.4, // length / flowArea = 12.5 m⁻¹
  });

  // SG to cold leg (SG at 5m, CL at 2m - going DOWN 3m, favors flow)
  state.flowConnections.push({
    id: 'flow-sg-coldleg',
    fromNodeId: 'sg-primary',
    toNodeId: 'cold-leg',
    flowArea: 0.4,
    hydraulicDiameter: 0.7,
    length: 5,
    elevation: 3, // Positive = going down = gravity favors forward flow
    resistanceCoeff: 3,
    massFlowRate: 0, // Start at zero, pump ramps up
    inertance: 5 / 0.4, // length / flowArea = 12.5 m⁻¹
  });

  // Cold leg to core (through pump) (CL at 2m, Core at 0m - going DOWN 2m, favors flow)
  state.flowConnections.push({
    id: 'flow-coldleg-core',
    fromNodeId: 'cold-leg',
    toNodeId: 'core-coolant',
    flowArea: 0.4,
    hydraulicDiameter: 0.7,
    length: 3,
    elevation: 2, // Positive = going down = gravity favors forward flow
    resistanceCoeff: 5, // Includes core resistance
    massFlowRate: 0, // Start at zero, pump ramps up
    inertance: 3 / 0.4, // length / flowArea = 7.5 m⁻¹
  });

  // Pressurizer surge line (small connection to hot leg)
  // Connected at top of hot leg to draw vapor during insurge
  // and bottom of pressurizer to draw liquid during outsurge
  state.flowConnections.push({
    id: 'flow-przr-surge',
    fromNodeId: 'hot-leg',
    toNodeId: 'pressurizer',
    flowArea: 0.05,
    hydraulicDiameter: 0.25,
    length: 8,
    elevation: -8, // Negative = going UP = gravity opposes flow
    fromElevation: 0.7, // Near top of hot leg (assumes ~0.8m diameter)
    toElevation: 0.1,   // Near bottom of pressurizer
    resistanceCoeff: 10,
    massFlowRate: 0, // Normally no flow
    inertance: 8 / 0.05, // length / flowArea = 160 m⁻¹ (high inertance, small pipe)
  });

  // =========================================================================
  // SECONDARY SIDE FLOW CONNECTIONS
  // =========================================================================

  // Secondary side flow rate: ~500 kg/s steam (at full power)
  // This is much lower than primary because we're moving steam, not liquid
  // Energy balance: Q = m_dot * h_fg ≈ 1000 MW = m_dot * 2000 kJ/kg => m_dot ≈ 500 kg/s
  const secondaryFlow = 500; // kg/s

  // SG to turbine inlet (steam leaves SG through steam dome)
  state.flowConnections.push({
    id: 'flow-sg-turbine',
    fromNodeId: 'sg-secondary',
    toNodeId: 'turbine-inlet',
    flowArea: 0.2,
    hydraulicDiameter: 0.5,
    length: 10,
    elevation: 0, // Same level
    resistanceCoeff: 5,
    massFlowRate: secondaryFlow,
    inertance: 10 / 0.2, // length / flowArea = 50 m⁻¹
  });

  // Turbine inlet to outlet (through turbine)
  state.flowConnections.push({
    id: 'flow-turbine',
    fromNodeId: 'turbine-inlet',
    toNodeId: 'turbine-outlet',
    flowArea: 0.2,
    hydraulicDiameter: 0.5,
    length: 5,
    elevation: 5, // Going down to ground level
    resistanceCoeff: 20, // High resistance through turbine stages
    massFlowRate: secondaryFlow,
    inertance: 5 / 0.2, // length / flowArea = 25 m⁻¹
  });

  // Turbine outlet to condenser (exhaust steam to condenser)
  state.flowConnections.push({
    id: 'flow-exhaust-condenser',
    fromNodeId: 'turbine-outlet',
    toNodeId: 'condenser',
    flowArea: 0.5,
    hydraulicDiameter: 0.8,
    length: 5,
    elevation: 2, // Going down to condenser basement
    resistanceCoeff: 5, // Moderate resistance
    massFlowRate: secondaryFlow,
    inertance: 5 / 0.5, // length / flowArea = 10 m⁻¹
  });

  // Condenser to feedwater (condensate extraction)
  // Condensate pump takes liquid from condenser hotwell (bottom)
  state.flowConnections.push({
    id: 'flow-condenser-feedwater',
    fromNodeId: 'condenser',
    toNodeId: 'feedwater',
    flowArea: 0.07,
    hydraulicDiameter: 0.3,
    length: 20,
    elevation: -2, // Going up from basement
    fromElevation: 0.1, // Draw from hotwell at bottom of condenser
    fromPhaseTolerance: 0, // Always draw liquid from bottom of hotwell
    toElevation: 0.5,   // Discharge to middle of feedwater tank
    resistanceCoeff: 10,
    massFlowRate: secondaryFlow,
    inertance: 20 / 0.07, // length / flowArea = 286 m⁻¹
  });

  // Feedwater to SG secondary (feedwater injection)
  // Feedwater pump delivers subcooled liquid to SG
  state.flowConnections.push({
    id: 'flow-feedwater-sg',
    fromNodeId: 'feedwater',
    toNodeId: 'sg-secondary',
    flowArea: 0.07,
    hydraulicDiameter: 0.3,
    length: 30,
    elevation: -5, // Going up to SG
    resistanceCoeff: 15,
    massFlowRate: secondaryFlow,
    inertance: 30 / 0.07, // length / flowArea = 429 m⁻¹
  });

  // =========================================================================
  // COMPONENTS
  // =========================================================================

  // Reactor coolant pump
  // Head calculation for ~5000 kg/s flow:
  // Total loop resistance needs ~12 bar to sustain 5000 kg/s
  // Pump head in meters: H = dP / (rho * g) = 12e5 / (850 * 9.81) = 144m
  // Using slightly higher to account for operating point on pump curve
  state.components.pumps.set('rcp-1', {
    id: 'rcp-1',
    running: true,
    speed: 1.0,
    effectiveSpeed: 0, // Starts at 0, ramps up over rampUpTime
    ratedHead: 150, // m - sized to overcome loop resistance at design flow
    ratedFlow: 5000, // kg/s
    efficiency: 0.85, // Typical large centrifugal pump efficiency
    connectedFlowPath: 'flow-coldleg-core',
    rampUpTime: 5.0, // seconds
    inertiaTime: 12.0, // seconds - a reactor coolant pump has a flywheel
  });

  // Main isolation valve (normally open)
  state.components.valves.set('msiv', {
    id: 'msiv',
    position: 1.0,
    failPosition: 0, // Closes on failure
    connectedFlowPath: 'flow-hotleg-sg',
  });

  // Condensate pump - lifts water from condenser hotwell to feedwater system
  // Head needed: overcome 2m elevation + friction + raise pressure slightly
  // Condenser at ~1 bar, feedwater system inlet at maybe 5-10 bar
  // H = dP / (rho * g) = 1e6 / (1000 * 9.81) = ~100 m for 10 bar rise
  // Plus 2m elevation = ~100m total
  state.components.pumps.set('condensate-pump', {
    id: 'condensate-pump',
    running: true,
    speed: 1.0,
    effectiveSpeed: 0, // Starts at 0, ramps up over rampUpTime
    ratedHead: 100, // m - sized to lift condensate from hotwell
    ratedFlow: 500, // kg/s
    efficiency: 0.85, // Typical condensate pump efficiency
    connectedFlowPath: 'flow-condenser-feedwater',
    rampUpTime: 5.0, // seconds
    inertiaTime: 3.0, // seconds
  });

  // Check valve on condensate line - prevents backflow from feedwater to condenser
  state.components.checkValves.set('condensate-check', {
    id: 'condensate-check',
    connectedFlowPath: 'flow-condenser-feedwater',
    crackingPressure: 10000, // 0.1 bar - typical check valve cracking pressure
  });

  // Feedwater pump - pressurizes condensate from condenser pressure to SG pressure
  // Head: ~55 bar - 1 bar = 54 bar = 5.4 MPa
  // For water at ~400K: rho ~940 kg/m³
  // H = dP / (rho * g) = 5.4e6 / (940 * 9.81) = 585 m
  state.components.pumps.set('fw-pump', {
    id: 'fw-pump',
    running: true,
    speed: 1.0,
    effectiveSpeed: 0, // Starts at 0, ramps up over rampUpTime
    ratedHead: 600, // m - sized for ~55 bar rise
    ratedFlow: 500, // kg/s
    efficiency: 0.85, // Typical feedwater pump efficiency
    connectedFlowPath: 'flow-feedwater-sg',
    rampUpTime: 5.0, // seconds
    inertiaTime: 3.0, // seconds
  });

  // Main steam isolation valve (MSIV on secondary side)
  state.components.valves.set('msiv-secondary', {
    id: 'msiv-secondary',
    position: 1.0,
    failPosition: 0, // Closes on failure
    connectedFlowPath: 'flow-sg-turbine',
  });

  // =========================================================================
  // NEUTRONICS INITIAL STATE
  // =========================================================================

  state.neutronics = {
    ...createDefaultNeutronics(),
    // Link to the demo reactor's core nodes
    coreId: 'core',
    fuelNodeId: 'fuel',
    coolantNodeId: 'core-coolant',
    power: 1000e6, // Start at full power
    nominalPower: 1000e6,
    precursorConcentration: 800.0,
    controlRodPosition: 0.97, // Partially withdrawn for criticality
  };

  // Set fuel heat generation to match power
  const fuelNode = state.thermalNodes.get('fuel');
  if (fuelNode) {
    fuelNode.heatGeneration = state.neutronics.power;
  }

  return state;
  */
}

/**
 * Create a simulation state from a user-constructed plant
 * Converts visual plant components to simulation nodes and connections
 */
/**
 * Ground of the plant being built. Every node and connection builder below
 * reads component elevations through absoluteBase(), which adds the ground
 * height under the component: `elevation` on a component means "above the
 * local ground". Set for the duration of createSimulationFromPlant.
 */
let buildTerrain: TerrainSpec | undefined;
/** How tall a mouth is that lies flat in a floor: its lip (m). */
const FLUSH_MOUTH = 0.02;

/** The plant being built's outside air (PlantState.ambient), for ambientAir. */
let buildAmbient: AmbientSettings | undefined;

function absoluteBase(component: { position: { x: number; y: number }; elevation?: number } | PlantComponent): number {
  return terrainHeightAt(buildTerrain, component.position) + ((component as any).elevation || 0);
}

/**
 * The reserved component id that means "the outside air" on a connection.
 *
 * `atmosphere` is already the model's one boundary node (see
 * createAtmosphereNode) and already where a rupture discharges. Naming it
 * as a connection endpoint is how a plant says a line is open to the
 * environment - a pool vent, a stack, a drain onto the ground - without a
 * component that would need a position, a volume and a drawing. Liquid that
 * crosses into it lands in the terrain basin under its SOURCE node, which is
 * what turns a leak into a puddle (operators/surface-water.ts).
 */
export const ENVIRONMENT_NODE_ID = 'atmosphere';

/**
 * The elevation the atmosphere node's own state is stated at: the terrain
 * datum, z = 0. `createAtmosphereNode` gives the node this elevation, and
 * because the node holds no liquid its 101325 Pa lives at its base (see
 * pressureAtConnection) - so the outside air is 1 atm at the datum and
 * 101325 - rho_air*g*z at height z, with rho_air the node's own density.
 *
 * It is also why an environment endpoint's "local" connection elevation is
 * its ABSOLUTE elevation: local elevations are measured from the node's own
 * reference, and for this node that reference is the datum.
 */
export const ENVIRONMENT_REFERENCE_ELEVATION = 0;

/**
 * Where a pipe's fluid actually is: the middle of its run.
 *
 * A pipe is drawn as a line between two points - `elevation` is the
 * centerline where it leaves its start component, `endElevation` where it
 * meets the component at its far end (construction sets both from the ports
 * it joins, and each end stands over its own ground) - so a line that
 * descends 3 m HOLDS a 3 m column of water. A pipe node is well mixed and
 * has no internal height, which makes it a POINT, and the point that
 * represents a segment's contents is its centroid: the mid-run elevation.
 * Half the column it holds then sits above that point and half below, so
 * each of the two lines at its ends carries half of the run's weight in its
 * own elevation change, which is what a staggered-grid momentum balance
 * asks for.
 *
 * `endElevation` used to be ignored entirely: the node sat at the START end,
 * its whole vertical run was charged to whichever connection came after it,
 * and its pressure was referenced to the top of a column it was carrying.
 * That pinned the PWR condensate line - 3.1 m down out of a condenser - at
 * the condenser's vacuum, where it flashed, went compressible, decoupled the
 * two connections, and drained the line to 10 kg of 0 C water.
 */
function pipeMidRun(pipe: any): number {
  const startElevation = terrainHeightAt(buildTerrain, pipe.position) + (pipe.elevation || 0);
  const endElevation = terrainHeightAt(buildTerrain, pipe.endPosition ?? pipe.position)
    + (pipe.endElevation ?? pipe.elevation ?? 0);
  return (startElevation + endElevation) / 2;
}

/** Default age of spent fuel in a pool (days) - a freshly offloaded core. */
export const DEFAULT_FUEL_AGE_DAYS = 30;

/**
 * The reactor power that fuel of this age must have been making, from the
 * decay heat it makes now.
 *
 * Way-Wigner: P(t)/P0 = 0.0622 (t^-0.2 - (t + T_op)^-0.2), t seconds since
 * shutdown, T_op the irradiation time. T_op is taken as four years - a
 * typical residence to discharge burnup - and the answer is insensitive to
 * it for cooling times of days to years, because the second term is small.
 *
 * This is used ONLY to size the radiological inventory. The heat itself is
 * whatever the component declares.
 */
export function ratedPowerFromDecayHeat(decayHeat: number, coolingSeconds: number): number {
  const T_OP = 4 * 365.25 * 86400;   // s - four years of irradiation
  const t = Math.max(1, coolingSeconds);
  const fraction = 0.0622 * (Math.pow(t, -0.2) - Math.pow(t + T_OP, -0.2));
  if (!(fraction > 0)) {
    throw new Error(
      `[Factory] Way-Wigner gave a non-positive decay fraction for a cooling ` +
      `time of ${(coolingSeconds / 86400).toFixed(1)} days. Fuel cannot be ` +
      `that old and still be warm.`);
  }
  return decayHeat / fraction;
}

/**
 * The plant MINUS anything that is still being built.
 *
 * A part placed while the plant runs stands on the map as a ghost until its
 * build timer runs out (src/game/build-queue.ts). It is a real entry in the
 * plant so it can be drawn, selected and cancelled - but it is not plant
 * yet, so no simulation may be built around it, and neither may any run that
 * lands on it. Filtering once here is what keeps every other pass in this
 * file from having to know that unfinished parts exist.
 *
 * The components themselves are NOT copied, only the map, so everything the
 * factory stamps back onto a component (simNodeId, ...) still lands on the
 * real object.
 */
function withoutUnbuiltParts(plantState: PlantState): PlantState {
  let anyGhost = false;
  for (const [, c] of plantState.components) {
    if ((c as { underConstruction?: boolean }).underConstruction) { anyGhost = true; break; }
  }
  if (!anyGhost) {
    const ghostRun = plantState.connections.some(
      c => (c as { underConstruction?: boolean }).underConstruction);
    if (!ghostRun) return plantState;
  }
  const components = new Map(plantState.components);
  const ghosts = new Set<string>();
  for (const [id, c] of components) {
    if ((c as { underConstruction?: boolean }).underConstruction) ghosts.add(id);
  }
  for (const id of ghosts) components.delete(id);
  const connections = plantState.connections.filter(conn =>
    !(conn as { underConstruction?: boolean }).underConstruction &&
    !ghosts.has(conn.fromComponentId) && !ghosts.has(conn.toComponentId));
  return { ...plantState, components, connections };
}

export function createSimulationFromPlant(plantStateIn: PlantState): SimulationState {
  const plantState = withoutUnbuiltParts(plantStateIn);
  for (const component of plantState.components.values()) {
    if (component.type === 'heatExchanger') hxMigrateTubeCount(component as any);
  }
  const state = createSimulationState();
  buildTerrain = plantState.terrain;
  buildAmbient = plantState.ambient;
  if (plantState.terrain) {
    state.terrain = buildTerrainModel(plantState.terrain);
    state.surfaceWater = createSurfaceWaterState(state.terrain);
  }

  checkCoolants(plantState);

  // Track which components have been processed
  const processedComponents = new Set<string>();

  // First pass: Create flow nodes for each volume-containing component
  for (const [id, component] of plantState.components) {
    // A building divided by floors is several nodes, one per room; everything
    // else (and an undivided building) is one. buildingRoomsOf returns a
    // single room with an empty suffix for the undivided case, so the node
    // keeps the bare component id it always had.
    const rooms = component.type === 'building' ? buildingRoomsOf(component) : [undefined];
    const barrel = component.type === 'reactorVessel' && component.coreBarrelId
      ? plantState.components.get(component.coreBarrelId) as CoreBarrelComponent | undefined
      : undefined;
    const flowNodes = rooms
      .map(room => createFlowNodeFromComponent(component, room, barrel, tankContents(component, plantState, room)))
      .filter((n): n is FlowNode => n !== null);
    for (const flowNode of flowNodes) {
      flowNode.position = { x: component.position.x, y: component.position.y };
      flowNode.groundHeight = terrainHeightAt(buildTerrain, component.position);
      state.flowNodes.set(flowNode.id, flowNode);
      processedComponents.add(id);
    }
    if (flowNodes.length > 0) {
      // Arrow rendering and the debug panel follow simNodeId. A divided
      // building has no single node to point at; the bottom room is the one
      // that keeps a plan view honest, and roomNodeIds carries the rest for
      // anything that wants them all.
      (component as any).simNodeId = flowNodes[0].id;
      if (flowNodes.length > 1) {
        (component as any).roomNodeIds = flowNodes.map(n => n.id);
        console.log(`[Factory] ${id}: ${flowNodes.length} rooms - ` +
          flowNodes.map(n => `${n.id} ${n.elevation.toFixed(2)}-` +
            `${(n.elevation + (n.height ?? 0)).toFixed(2)} m (${n.volume.toFixed(0)} m3)`).join(', '));
      }
    }

    if (component.type === 'condenser') {
      const c = component as CondenserComponent;
      const running = c.coolingWaterRunning ?? true, speed = c.coolingWaterSpeed ?? 1;
      const rating = {
        ratedHead: COOLING_WATER_HEAD, ratedFlow: state.flowNodes.get(id)!.coolingWaterFlow!, efficiency: MOTOR_PUMP_EFFICIENCY,
      };
      state.components.pumps.set(id, {
        id, running, speed, effectiveSpeed: running ? speed : 0, ...rating,
        connectedFlowPath: '', closedLoop: true, rampUpTime: 10, npshRequired: 0, pumpType: 'centrifugal',
        inertiaTime: pumpInertiaTime(rating, COOLING_WATER_PUMP_RPM, 0),
        motorElevation: absoluteBase(component) + DEFAULT_PUMP_MOTOR_ELEVATION,
      });
    }

    // Create pump state if this is a pump
    if (component.type === 'pump') {
      const pumpState = createPumpStateFromComponent(component);
      if (pumpState) {
        rateCompressor(component as PumpComponent, pumpState, plantState, state);
        // Where the motor is, in the world: the ground, the pump's own
        // elevation above it, and the motor's height on the machine
        pumpState.motorElevation = absoluteBase(component) + pumpMotorElevation(component as PumpComponent);
        state.components.pumps.set(pumpState.id, pumpState);
        // Link plant component to pump state for debug panel
        (component as any).simPumpId = pumpState.id;
      }
    }

    // Create valve state if this is a valve
    if (component.type === 'valve') {
      const valve = component as any;
      if (valve.valveType === 'check') {
        // Check valves go in the checkValves map
        state.components.checkValves.set(component.id, {
          id: component.id,
          connectedFlowPath: '', // Set later when connections are processed
          crackingPressure: valve.crackingPressure || 10000, // Default 0.1 bar
        });
        // Link plant component to check valve state for debug panel
        (component as any).simValveId = component.id;
      } else if (valve.valveType === 'relief' || valve.valveType === 'porv') {
        // Relief valves and PORVs: pressure-actuated devices. The pop/reseat
        // logic runs in ControlSystemOperator; here we record the setpoint
        // config. senseNodeId is resolved after connections are processed.
        if (!(valve.setpoint > 0)) {
          throw new Error(
            `[Factory] ${valve.valveType} valve '${component.id}' has no setpoint - ` +
            `a relief valve without a set pressure cannot function`
          );
        }
        const valveState = createValveStateFromComponent(component);
        if (valveState) {
          valveState.relief = {
            setpoint: valve.setpoint,
            blowdown: valve.blowdown ?? 0.05,
            senseNodeId: '', // Resolved after connections are processed
            controlMode: valve.valveType === 'porv' ? (valve.controlMode ?? 'auto') : 'auto',
          };
          valveState.reliefOpen = (valveState.position ?? 0) > 0.01;
          state.components.valves.set(valveState.id, valveState);
          (component as any).simValveId = valveState.id;
        }
      } else if (valve.valveType === 'blowout') {
        // Blowout panel / rupture disc: sacrificial, differential-actuated,
        // never recloses. The nodes it senses across are the ones its own two
        // connections reach, resolved in the wiring pass below.
        if (!(valve.blowoutDifferential > 0)) {
          throw new Error(
            `[Factory] blowout panel '${component.id}' has no blowoutDifferential - ` +
            `a panel with no rated differential would never let go, and a zero ` +
            `one would be open from the first step`
          );
        }
        const valveState = createValveStateFromComponent(component);
        if (valveState) {
          // A panel is a piece of structure, not an instrument, so the
          // pressure it actually lets go at scatters the way a wall's burst
          // pressure does - same draw, same reason (initializeBurstStates).
          // The rated differential is the median; this is the one it has.
          // ASME VIII UG-127 allows a rupture disc +/-5% on its marked burst
          // pressure, which this sigma brackets at about 0.7 sigma, and a
          // frangible building panel is a cruder device than a stamped disc.
          // Relief VALVES deliberately do not get this: a spring setpoint is
          // set and tested on the bench, not left to a heat of plate.
          const panelScatter = drawStrengthFactor();
          valveState.blowout = {
            differential: valve.blowoutDifferential * panelScatter,
            ratedDifferential: valve.blowoutDifferential,
            scatter: panelScatter,
            fromNodeId: '', // Resolved after connections are processed
            toNodeId: '',
          };
          valveState.blowoutOpen = (valveState.position ?? 0) > 0.01;
          state.components.valves.set(valveState.id, valveState);
          (component as any).simValveId = valveState.id;
        }
      } else {
        // Standard valves (gate, globe, ball, butterfly)
        const valveState = createValveStateFromComponent(component);
        if (valveState) {
          state.components.valves.set(valveState.id, valveState);
          (component as any).simValveId = valveState.id;
        }
      }
    }

    // Create thermal nodes for heat-generating components (vessels/core barrels with fuel)
    const hasFuel = (component as any).fuelRodCount > 0;
    const isReactorVessel = component.type === 'reactorVessel';
    const isCoreBarrel = component.type === 'coreBarrel';
    const isVesselWithFuel = component.type === 'vessel' && hasFuel;

    // New architecture: fuel is on core barrel, not reactor vessel
    // Legacy: fuel is on reactor vessel with insideBarrelId/outsideBarrelId
    if (isVesselWithFuel || (isReactorVessel && hasFuel) || (isCoreBarrel && hasFuel)) {
      // The cell grid this core is divided into (1 x 1 unless it declares
      // otherwise, which reproduces the single-node core exactly). The gas
      // levels are split off first, so every later reference - thermal
      // wiring, neutronics, the reflector - sees the nodes it will use.
      const grid = coreGrid(component as any);
      const fill = (state: SimulationState, grid: CoreGrid, lattice?: LatticeParams, quiet = false): void => {
        const start = nodalizedCoreStart(component, grid, plantState);
        if ((component as any).fuelForm === 'pebbles') {
          const whole = state.flowNodes.get(id);
          splitCoreGasNodes(component as any, grid,
            pebbleLevelPath(corePebbleGeometry(component), grid), state,
            (component as any).coreBottomElevation ?? 0.5,
            start && whole ? (level, volume) => createFluidState(start.gas[level],
              startingPressure((component as any).fluid, NaN), 'vapor', 1, volume,
              (component as any).initialNcg) : undefined);
        } else if (!grid.single) {
          const whole = state.flowNodes.get(id);
          if (!isCoreBarrel || !whole) {
            throw new Error(
              `[Factory] Core '${id}' declares a ${grid.nLevels} x ${grid.nRings} grid, but only a core in a core ` +
              `barrel can be divided: the lines into a ${component.type} do not know its levels.`);
          }
          splitCoreGasNodes(component as any, grid, rodLevelPath(id, coreRodGeometry(component), grid), state,
            (component as any).coreBottomElevation ?? 0.5,
            rodLevelFluid(whole, grid, a => start?.gas[a] ?? whole.fluid.temperature,
              !startsShutDown(component as any) && coreFlowsUp(component, grid, plantState), (component as CoreBarrelComponent).inletTemperature));
        }
        const thermalNodes = createThermalNodesFromCore(component, grid, start);
        for (const node of thermalNodes) {
          state.thermalNodes.set(node.id, node);
        }

        // Set up neutronics (thermal + flow nodes for this core exist by now)
        state.neutronics = createNeutronicsFromCore(component, state, lattice, quiet);
      };
      const settled = settledCore(component, grid, state, fill);
      fill(state, settled.grid, settled.lattice);

      // Create convection connection from fuel to coolant
      // For core barrels, the coolant is the core barrel's own flow node
      // For reactor vessels (legacy), the coolant is in the inside barrel
      let coolantFlowNodeId: string;
      if (isCoreBarrel) {
        // New architecture: core barrel IS the core region flow node
        coolantFlowNodeId = id;
      } else if (isReactorVessel) {
        const rv = component as ReactorVesselComponent;
        // Legacy architecture: insideBarrelId is the core coolant
        coolantFlowNodeId = (rv as any).insideBarrelId || id;
      } else {
        coolantFlowNodeId = id;
      }

      // Get fuel geometry for liquid-level-dependent heat transfer
      const coreComp = component as any;
      const isPebbleBed = coreComp.fuelForm === 'pebbles';
      const coreBottomElevation = coreComp.coreBottomElevation ?? 0.5; // Default 0.5m above barrel bottom

      // Coolant-facing surface: rod cladding, or the pebble bed's spheres.
      // Heat path is fuel -> clad/matrix (conduction) -> coolant
      // (convection), so the surface the boiling curve sees is the node
      // whose temperature drives post-CHF dryout, oxidation, damage limits.
      const geo = isPebbleBed ? null : coreRodGeometry(component);
      const pebbleGeo = isPebbleBed ? corePebbleGeometry(component) : null;
      const surfaceArea = isPebbleBed ? pebbleGeo!.bedSurfaceArea : geo!.rodOuterArea;
      const surfaceD = isPebbleBed ? pebbleGeo!.pebbleDiameter : geo!.rodDiameter;
      const activeH = isPebbleBed ? pebbleGeo!.activeHeight : geo!.activeHeight;

      // A pebble bed's heat paths are per cell (core-cells.ts), which for a
      // 1 x 1 grid is the same single convection connection, fuel-to-matrix
      // conduction and oxidation record it always had.
      if (isPebbleBed) {
        wireCoreCellHeatPaths(component as any, grid, pebbleGeo!, state,
          coreBottomElevation);
      } else for (const cell of coreCells(grid)) {
      const f = cell.volumeFraction, cellCoolant = grid.single ? coolantFlowNodeId : cell.gasNodeId;
      const cellHeight = activeH * (grid.levelBounds[cell.level + 1] - grid.levelBounds[cell.level]);
      const ringShare = grid.single ? 1 : f * activeH / cellHeight, foot = rodCellFoot(state, grid, cell, geo!, coreBottomElevation);
      state.convectionConnections.push({
        id: `convection-${id}${cell.suffix}`,
        thermalNodeId: cell.matrixNodeId,
        flowNodeId: cellCoolant,
        obstacle: true,
        surfaceArea: surfaceArea * f,
        characteristicDiameter: surfaceD,
        // The passage washing the rods, distinct from the rods themselves: all
        // of the level's, since its rings share its flow.
        flowPassageArea: geo!.passageArea,
        flowHydraulicDiameter: geo!.flowHydraulicDiameter,
        bundleFactor: geo!.bundleFactor,
        tubeBottomElevation: foot,
        tubeHeight: cellHeight,
      });

        // Fuel-to-clad conductance: the series resistance of the pellet
        // interior, the pellet-clad gap and half the clad wall. All three
        // terms are live in temperature now (rodConduction on the connection,
        // evaluated by ConductionRateOperator every step) rather than frozen
        // at build time, because all three move: UO2's k falls by a factor of
        // 3.7 over the range a pin visits, Zircaloy's rises by 70%, and the
        // gap's conductance depends on the gas in it and on both faces'
        // temperatures.
        //
        // `conductance: 0` is deliberate - this path is ENTIRELY the
        // rodConduction block, which adds to it. The build-time scalar it
        // replaces is gone rather than kept as a parallel path.
        state.thermalConnections.push({
          id: `conduction-${id}-fuel-clad${cell.suffix}`,
          fromNodeId: cell.fuelNodeId,
          toNodeId: cell.matrixNodeId,
          conductance: 0,
          rodConduction: {
            pelletRadius: geo!.pelletRadius,
            cladThickness: geo!.cladThickness,
            rodOuterArea: geo!.rodOuterArea * f,
            fuelMaterial: coreFuelMaterial(component),
            cladMaterial: coreCladMaterial(component),
            gap: coreFuelGap(component),
          },
        });

        // High-temperature Zr-steam oxidation tracking on the clad
        // (Baker-Just kinetics in CladdingOxidationRateOperator; H2
        // released to coolant).
        const cladNode = state.thermalNodes.get(cell.matrixNodeId);
        if (cladNode) {
          const steel = coreCladMaterial(component) === 'stainless-steel';
          if (!steel) cladNode.oxidation = {
            oxidizedFraction: 0,
            totalZrMass: cladNode.mass,
            associatedCoolantNode: cellCoolant,
          };
          const fuelNode = state.thermalNodes.get(cell.fuelNodeId)!, pellets = Math.PI * geo!.pelletRadius ** 2 * geo!.rodCount * activeH;
          fuelNode.rodBundle = {
            coreId: id, cladNodeId: cladNode.id, flowNodeId: cellCoolant,
            ...(grid.single ? {} : {
              cell: {
                suffix: cell.suffix, standing: 1, fuelBuilt: fuelNode.mass, cladBuilt: cladNode.mass,
                ...(cell.level > 0 ? { below: grid.cells[cell.level - 1][cell.ring].fuelNodeId } : {}),
              },
            }),
            bottom: foot, height: cellHeight,
            coreArea: geo!.coreArea * ringShare, freeArea: geo!.freeFlowArea * ringShare,
            bypassArea: (geo!.passageArea - geo!.freeFlowArea) * ringShare,
            hydraulicDiameter: geo!.flowHydraulicDiameter, roughness: ROUGHNESS_DRAWN_TUBING,
            fuelVolume: pellets * f, cladVolume: (geo!.rodCrossSection * activeH - pellets) * f, damage: 0,
            rodDiameter: geo!.rodDiameter, cladThickness: geo!.cladThickness, burst: 0, ballooned: 0, gapOwed: 0,
            pinPressure: steel ? STEEL_PIN_PRESSURE : PIN_PRESSURE_SHARE * ratedPressure(component, plantState),
            ...(steel ? { steel } : {}),
          };
        }
      }

      if (!isPebbleBed && !grid.single) wireRodCells(id, grid, geo!, coreFuelMaterial(component), state, coreBottomElevation);

      // Fission-product inventory for release modeling (equilibrium core:
      // ~700 mol noble gas, ~250 mol volatile CsI-class per GWt). Released
      // by FissionProductReleaseOperator when the fuel overheats.
      // Each cell carries its own share (inventoryFraction). For pebbles that is
      // by VOLUME rather than by power: MEDUL fuelling puts all six passes at every location, so the
      // inventory per unit volume is nearly uniform even where the power
      // density is not. Per-cell inventory is the point of the grid - release
      // goes as exp(-Q/RT) and it is the hot cells that let go.
      const ratedPower = coreComp.nominalPower ?? coreComp.thermalPower ?? 1000e6;
      for (const cell of coreCells(grid)) {
        const fpFuelNode = state.thermalNodes.get(cell.fuelNodeId);
        if (!fpFuelNode) continue;
        const share = cell.inventoryFraction;
        fpFuelNode.fissionProducts = {
          inventory: coreInventory(ratedPower, share),
          initial: coreInventory(ratedPower, share),
          booth: BOOTH_GAP,
          associatedCoolantNode: cell.gasNodeId,
          // Pebble fuel is TRISO: the inventory sits behind each particle's
          // SiC and only failed particles release (triso.ts).
          ...(isPebbleBed ? {
            trisoDefectFraction: coreComp.trisoDefectFraction ?? DEFAULT_TRISO_DEFECT_FRACTION,
            trisoKernel: coreComp.kernelMaterial ?? DEFAULT_TRISO_KERNEL,
            trisoDamage: 0,
          } : {}),
        };
      }

      // ------------------------------------------------------------------
      // Corium relocation targets (rod cores in a vessel): molten fuel/clad
      // candles down into a melt pool in the vessel lower head
      // (CoriumRelocationRateOperator moves the mass). Two nodes:
      //   `${id}-corium`          the relocated melt pool
      //   `${vesselId}-lowerhead` the lower head steel it sits on (creep
      //                           rupture reads this as the wall T)
      // Pebble beds are excluded: TRISO fuel doesn't slump (graphite
      // matrix holds geometry to far higher temperatures).
      // ------------------------------------------------------------------
      if (!isPebbleBed) {
        const vesselId = isCoreBarrel ? (component as any).containedBy : id;
        const vesselComp = vesselId ? plantState.components.get(vesselId) : undefined;
        const vesselNode = vesselId ? state.flowNodes.get(vesselId) : undefined;
        if (!vesselComp || !vesselNode) {
          console.warn(`[Factory] Core ${id}: no containing vessel - corium relocation disabled ` +
            `(a bare core barrel has no lower head to slump into)`);
        } else {
          const fuelNode = state.thermalNodes.get(grid.cells[0][0].fuelNodeId);
          for (const cell of coreCells(grid)) {
            const fuel = state.thermalNodes.get(cell.fuelNodeId), clad = state.thermalNodes.get(cell.matrixNodeId);
            // (steel-clad pins stop the run before they go anywhere: steel-pins.ts)
            if (coreCladMaterial(component) === 'stainless-steel') {
              for (const n of [fuel, clad]) if (n) n.initialMass = n.mass;
              continue;
            }
            if (fuel) {
              fuel.initialMass = fuel.mass;
              fuel.relocatesTo = `${id}-corium`;
              // In-vessel melt outgasses into the core coolant, as the fuel
              // does (no releaseTo); createMcciNodes adds the debris bed
              fuel.meltLocations = [{ nodeId: `${id}-corium` }];
            }
            if (clad) {
              clad.initialMass = clad.mass;
              clad.relocatesTo = `${id}-corium`;
            }
          }

          const headRadius = ((vesselComp as any).innerDiameter ?? 4) / 2;
          const headThickness = (vesselComp as any).wallThickness ?? 0.2;
          const headArea = 2 * Math.PI * headRadius * headRadius; // hemisphere inner
          const poolArea = Math.PI * headRadius * headRadius;

          state.thermalNodes.set(`${id}-corium`, {
            id: `${id}-corium`,
            label: `${component.label || 'Core'} corium (relocated melt)`,
            associatedVesselNode: vesselId,
            temperature: fuelNode?.temperature ?? 600,
            mass: 1, // seed mass; relocation grows it (zero mass breaks dT/dt)
            initialMass: 1,
            // A metal core's melt is metal: it runs, and freezes, 1400 K
            // colder than the oxide
            ...(fuelMakeupOf(component as any).fuelMaterial === 'metal' ? {
              ...solidNodeProperties(coreFuelMaterial(component), fuelNode?.temperature ?? 600),
              ...fuelMelting(coreFuelMaterial(component)),
            } : {
              ...solidNodeProperties('corium-oxide', fuelNode?.temperature ?? 600),
              meltingPoint: fuelMelting(coreFuelMaterial(component)).meltingPoint,
              latentHeatFusion: 270e3,
            }),
            characteristicLength: 0.3,
            surfaceArea: poolArea,
            heatGeneration: 0,        // decay-heat share deposited by HeatGeneration
            maxTemperature: 3200,
            // Unoxidized metal carried in with relocating clad (Zr) - the
            // MCCI oxidation feedstock once the melt goes ex-vessel
            metal: { zr: 0, fe: 0 },
          });

          const headSteel = thermalMaterialOf((vesselComp as any).material);
          state.thermalNodes.set(`${vesselId}-lowerhead`, {
            id: `${vesselId}-lowerhead`,
            label: `${vesselComp.label || 'Vessel'} lower head`,
            temperature: vesselNode.fluid.temperature,
            mass: headArea * headThickness * SOLID_DENSITY[headSteel],
            initialMass: headArea * headThickness * SOLID_DENSITY[headSteel],
            ...solidNodeProperties(headSteel, vesselNode.fluid.temperature),
            characteristicLength: headThickness,
            surfaceArea: headArea,
            heatGeneration: 0,
            maxTemperature: 1700,
            // Real melting data: the corium pool can melt through the head
            // (apparent-heat-capacity plateau; molten steel candles into the
            // ex-vessel debris and the melted-away fraction is the breach
            // hole size - see CoriumRelocationRateOperator/BurstCheckOperator)
            meltingPoint: 1700,       // K - steels, carbon or stainless
            latentHeatFusion: 250e3,  // J/kg
          });

          addPenetrations(vesselComp, vesselNode, state);
          if (fuelNode?.rodBundle) addCorePlate(state, id, vesselId!, component.label || 'Core');

          // Corium heat transfer (pool -> lower head, pool -> water quench)
          // lives in CoriumRelocationRateOperator with MASS-SCALED contact
          // areas: a static full-pool coupling on the 1 kg seed node gives
          // it a ~60 ms time constant that throttles the whole simulation.
          state.convectionConnections.push({
            id: `convection-${vesselId}-lowerhead`,
            thermalNodeId: `${vesselId}-lowerhead`,
            flowNodeId: vesselId,
            surfaceArea: headArea,
            characteristicDiameter: 2 * headRadius,
            tubeBottomElevation: 0,
            tubeHeight: headRadius,
          });

          // Ex-vessel debris bed + basemat (for MCCI after vessel breach)
          // are created in a separate pass, createMcciNodes, AFTER all flow
          // nodes exist - the containment building's node may not have been
          // built yet at this point in the component loop.
        }
      }
    }

    if (component.type === 'iceCondenser') divideIceBed(component, state);

    // ------------------------------------------------------------------
    // Spent-fuel racks: the same rod bundle a core is made of, standing in
    // a pool, with a CONSTANT heat generation instead of neutronics. The
    // heat path is pellets -> cladding (conduction) -> water (convection).
    //
    // The rack is cut into sections one above the other (rack-sections.ts),
    // each with its share of everything: a falling level uncovers them from
    // the top, and those out of the water are cooled by what comes up through
    // the ones below (operators/rising-gas.ts).
    // ------------------------------------------------------------------
    if (component.type === 'pool') {
      const pool = component as any;
      const geo = poolRackGeometry(component);
      const poolNode = state.flowNodes.get(id);
      const waterT = poolNode?.fluid.temperature ?? 303.15;
      const rackT = pool.rackTemperature ?? waterT;

      const share = 1 / RACK_SECTIONS;
      const where = (k: number): string => ` (section ${k + 1} of ${RACK_SECTIONS} from the bottom)`;
      for (let k = 0; k < RACK_SECTIONS; k++) {
        state.thermalNodes.set(rackPelletsId(id, k), {
          id: rackPelletsId(id, k),
          label: `${component.label || 'Pool'} Fuel${where(k)}`,
          temperature: rackT,
          mass: geo.fuelMass * share,
          ...solidNodeProperties('uo2', rackT),
          characteristicLength: geo.pelletRadius,
          surfaceArea: 2 * Math.PI * geo.pelletRadius * geo.activeHeight * geo.rodCount * share,
          heatGeneration: (pool.fuelPower ?? 0) * share,
          maxTemperature: 2800,
          meltingPoint: 2800,
          latentHeatFusion: 274e3,
        });
        state.thermalNodes.set(rackCladId(id, k), {
          id: rackCladId(id, k),
          label: `${component.label || 'Pool'} Cladding${where(k)}`,
          temperature: rackT,
          mass: geo.cladMass * share,
          ...solidNodeProperties('zircaloy', rackT),
          characteristicLength: geo.cladThickness,
          surfaceArea: geo.rodOuterArea * share,
          heatGeneration: 0,
          maxTemperature: 1500,
          meltingPoint: 2100,
          latentHeatFusion: 225e3,
          // Zr oxidation on uncovered racks - in steam while there is water
          // left to boil, and in AIR once there is not. The exothermic
          // runaway, the hydrogen and the metal it eats are the real
          // spent-fuel hazard (CladdingOxidationRateOperator).
          oxidation: {
            oxidizedFraction: 0,
            totalZrMass: geo.cladMass * share,
            associatedCoolantNode: id,
          },
        });
      }

      // What is actually radioactive in there. The pool states its DECAY
      // HEAT, not a reactor power, so the inventory is derived from the heat
      // and the fuel's age: Way-Wigner run backwards gives the rated power
      // this fuel came off, and the core model's per-GWt equilibrium
      // inventory then gives the moles. One stated assumption (how long ago
      // it was discharged) instead of a magic number, and a pool of
      // month-old fuel comes out ~30x hotter in curies than one of
      // decade-old fuel at the same 8 MW, which is the truth of it.
      if ((pool.fuelPower ?? 0) > 0) {
        const ratedPower = ratedPowerFromDecayHeat(
          pool.fuelPower ?? 0, (pool.fuelAgeDays ?? DEFAULT_FUEL_AGE_DAYS) * 86400);
        for (let k = 0; k < RACK_SECTIONS; k++) {
          state.thermalNodes.get(rackPelletsId(id, k))!.fissionProducts = {
            inventory: coreInventory(ratedPower, share),
            initial: coreInventory(ratedPower, share),
            booth: BOOTH_GAP,
            associatedCoolantNode: id,
            coolingAge: (pool.fuelAgeDays ?? DEFAULT_FUEL_AGE_DAYS) * 86400,
          };
        }
        console.log(`[Factory] Pool ${id}: ${(pool.fuelPower! / 1e6).toFixed(1)} MW of decay heat at ` +
          `${((pool.fuelAgeDays ?? DEFAULT_FUEL_AGE_DAYS)).toFixed(0)} days out of the reactor is the ` +
          `tail of a ${(ratedPower / 1e9).toFixed(2)} GWt core - ` +
          `${(CORE_MOL_PER_W.Xe * ratedPower).toFixed(0)} mol of noble gas and ` +
          `${fpAerosolMass(coreInventory(ratedPower)).toFixed(0)} kg of fission product classes in the racks`);
      }
      // Melt and relocation. Racks hot enough to melt slump to the pool floor
      // - there is no vessel between them and the concrete - so the melt goes
      // straight to a debris bed on the floor and McciRateOperator attacks the
      // floor slab under it: the same two nodes a core gets once its lower
      // head has gone, with the pool's own flow node as the space above
      // (quench while water covers the floor, radiation into the gas once it
      // does not, and the concrete's gases vent into it). Without this a
      // drained rack had nowhere to put its decay heat once the chimney
      // through the pool could not carry it, and simply kept heating.
      {
        const debrisId = `${id}-corium-ex`;
        for (let k = 0; k < RACK_SECTIONS; k++) {
          const pellets = state.thermalNodes.get(rackPelletsId(id, k))!;
          const clad = state.thermalNodes.get(rackCladId(id, k))!;
          pellets.initialMass = pellets.mass;
          clad.initialMass = clad.mass;
          pellets.relocatesTo = debrisId;
          clad.relocatesTo = debrisId;
          pellets.meltLocations = [{ nodeId: debrisId, releaseTo: id }];
        }
        const floorArea = (pool.side ?? 12) * (pool.side ?? 12);
        const slab = pool.wallThickness ?? 1.2;   // m - the floor slab
        state.thermalNodes.set(debrisId, {
          id: debrisId,
          label: `${component.label || 'Pool'} fuel debris on the floor`,
          associatedVesselNode: id,
          temperature: waterT,
          mass: 1, // seed mass; relocation grows it (zero mass breaks dT/dt)
          initialMass: 1,
          ...solidNodeProperties('corium-oxide', waterT),
          characteristicLength: 0.2,
          surfaceArea: floorArea,   // full-spread footprint (mass-scaled in use)
          heatGeneration: 0,        // decay-heat share deposited by HeatGeneration
          maxTemperature: 3200,
          meltingPoint: 2400,       // corium-concrete mixture solidus scale
          latentHeatFusion: 300e3,
          metal: { zr: 0, fe: 0 },
          slagMass: 0,
        });
        // The floor slab plus an equal notional layer of ground under it, so
        // ablation carries on smoothly past melt-through (same inventory rule
        // as a building basemat - see createMcciNodes)
        state.thermalNodes.set(`${id}-basemat`, {
          id: `${id}-basemat`,
          label: `${component.label || 'Pool'} floor slab`,
          temperature: waterT,
          mass: floorArea * slab * 2 * CONCRETE_DENSITY,
          initialMass: floorArea * slab * 2 * CONCRETE_DENSITY,
          ...solidNodeProperties('concrete', waterT),
          characteristicLength: slab,
          surfaceArea: floorArea,
          heatGeneration: 0,
          maxTemperature: 1500,
        });
      }

      // Pellet interior r/(4k), gas gap, half the clad wall - in series, the
      // same rod resistance the core uses, through the same rodConduction
      // block so a rack and a core cannot drift apart.
      //
      // The gap is closed with no option to open it, and here that is not a
      // default but a fact: this is DISCHARGED fuel. It has spent four to six
      // years in a core, so irradiation swelling and clad creepdown have shut
      // its gap - there is no such thing as a fresh gap in a spent-fuel rack.
      for (let k = 0; k < RACK_SECTIONS; k++) {
        state.thermalConnections.push({
          id: `conduction-${id}-pellets-clad-${k + 1}`,
          fromNodeId: rackPelletsId(id, k),
          toNodeId: rackCladId(id, k),
          conductance: 0,
          rodConduction: {
            pelletRadius: geo.pelletRadius,
            cladThickness: geo.cladThickness,
            rodOuterArea: geo.rodOuterArea * share,
            fuelMaterial: 'uo2',
            cladMaterial: 'zircaloy',
            gap: defaultFuelGap(createGasComposition({ He: 1 })),
          },
        });
        state.convectionConnections.push({
          id: `convection-${id}-racks-${k + 1}`,
          thermalNodeId: rackCladId(id, k),
          flowNodeId: id,
          obstacle: true,
          surfaceArea: geo.rodOuterArea * share,
          characteristicDiameter: geo.rodDiameter,
          flowPassageArea: geo.freeFlowArea,
          flowHydraulicDiameter: geo.flowHydraulicDiameter,
          bundleFactor: geo.bundleFactor,
          tubeBottomElevation: geo.bottomElevation + geo.activeHeight * k * share,
          tubeHeight: geo.activeHeight * share,
          // Gas comes in under the rack all round
          risingGas: { column: `${id}-racks`, edge: 4 * (pool.side ?? 12) },
        });
        if (k === 0) continue;
        // Along the rods from the section below: what keeps a burning section
        // from standing at 2500 C on top of one that hardly glows
        const length = geo.activeHeight * share;
        state.thermalConnections.push({
          id: `conduction-${id}-pellets-${k}-${k + 1}`,
          fromNodeId: rackPelletsId(id, k - 1),
          toNodeId: rackPelletsId(id, k),
          conductance: 0,
          rodAxial: { material: 'uo2', length },
        }, {
          id: `conduction-${id}-clad-${k}-${k + 1}`,
          fromNodeId: rackCladId(id, k - 1),
          toNodeId: rackCladId(id, k),
          conductance: 0,
          rodAxial: {
            material: 'zircaloy', length,
            channel: {
              area: geo.freeFlowArea,
              hydraulicDiameter: geo.flowHydraulicDiameter,
              rodArea: geo.rodOuterArea * share,
              emissivity: OXIDIZED_CLAD_EMISSIVITY,
              flowNodeId: id,
              bottom: geo.bottomElevation + (k - 0.5) * length,
            },
          },
        });
      }
      console.log(
        `[Factory] Pool ${id}: ${geo.rodCount} rods, ${geo.rodOuterArea.toFixed(0)} m2 wetted, ` +
        `${((geo.fuelMass + geo.cladMass) / 1000).toFixed(0)} t of fuel at ` +
        `${((pool.fuelPower ?? 0) / 1e6).toFixed(2)} MW, active fuel ` +
        `${geo.bottomElevation.toFixed(2)}-${(geo.bottomElevation + geo.activeHeight).toFixed(2)} m above the floor`
      );
    }

    // Create thermal nodes and shell-side flow node for heat exchangers
    if (component.type === 'heatExchanger') {
      // Create shell-side flow node for heat exchanger
      const shellNode = createHeatExchangerShellNode(component);
      // `extractionSource` used to tag this shell as a turbine stage. Since
      // the staged expansion (expandTurbines) a stage must sit IN the steam
      // path - fed by the stage above, feeding the one below - and a heater
      // shell is a dead end, so the tag made the shell the machine's FIRST
      // stage: the bleed line became "the turbine inlet", the main steam
      // entering the exhaust node did no work at all (the old Xe-100 layout: 4.7 MW of
      // shaft from 49 kg/s of 165-bar steam), and the governor throttled the
      // bleed as if it were the admission. Bleed from a turbine by piping
      // from its extraction port (stages > 1); a line from the steam header
      // is a header tap and arrives throttled, which is what it is.
      if ((component as any).extractionSource) {
        console.error(
          `[Factory] ⚠⚠ '${id}': 'extractionSource' is no longer supported and is IGNORED - ` +
          `it made this heater shell the turbine's first stage and broke the turbine's ` +
          `work accounting. Pipe the bleed from the turbine's extraction port instead.`
        );
      }
      state.flowNodes.set(shellNode.id, shellNode);

      // Bundles beyond the first: the first one came out of the flow-node pass
      // above (and owns simNodeId), the rest are built here. Each is a fully
      // independent tube-side flow path sharing this shell.
      const nBundles = hxBundleCount(component as any);
      for (let b = 1; b < nBundles; b++) {
        const bundleNode = createHeatExchangerTubeNode(component, b);
        state.flowNodes.set(bundleNode.id, bundleNode);
      }
      for (let b = 0; b < nBundles; b++) {
        const metal = createHeatExchangerThermalNode(component, b);
        state.thermalNodes.set(metal.id, metal);
      }

      // Create convection connections for tube and shell sides
      // The HX creates two flow nodes: id-tube and id-shell
      const hxComp = component as any;
      const hxHeight = hxComp.height || 5; // m - default HX height
      // Tube surface from actual tube geometry: per-tube length is ~2.1x the
      // bundle height for a U-tube (up + bend + down), ~1x for straight.
      // The old 0.5 m²/tube constant underestimated a 13 m U-tube ~3x, which
      // (together with node-scale h) silently capped SG capacity.
      const tubeOD = hxComp.tubeOD || 0.022; // m
      const tubeLength = hxTubeLength(hxComp);
      // Per-bundle share of the tubing. The tube count is the exchanger total,
      // so N bundles each carry 1/N of the area, the metal and the shell flow.
      const tubeArea = Math.PI * tubeOD * tubeLength * (hxComp.tubeCount || 1000) / nBundles;

      for (let b = 0; b < nBundles; b++) {
        const tubeNodeId = hxTubeNodeId(id, b);
        const metalId = hxTubeMetalId(id, b);

        // Moving-boundary once-through SG (docs/otsg-moving-boundary-design.md):
        // the tube node carries a sectioned subcooled/boiling/superheat model,
        // and OtsgRateOperator replaces BOTH bulk convection connections with
        // the counterflow gas march + per-section wall exchange. Opt-in so
        // every existing plant is untouched.
        if (hxComp.tubeModel === 'moving-boundary') {
          const tubeNode = state.flowNodes.get(tubeNodeId);
          if (!tubeNode) {
            throw new Error(`[Factory] ${id}: tubeModel 'moving-boundary' but no tube node was built`);
          }
          // Initial partition: seed modest subcooled and superheat sections and
          // let the interface dynamics find their real sizes - the partition
          // self-corrects within tens of seconds because the fluxes depend on
          // heat and flow, not on this guess.
          // The metal is split into FIXED axial zones of equal length, feed
          // end to steam end, each its own thermal node. The metal stays put
          // and the water sections slide over it: each zone exchanges heat
          // with whichever sections currently cover it (otsgZoneOverlaps).
          // One shared metal node cannot work - the boiling section's
          // enormous film coefficient pins it within a few K of T_sat, which
          // clamps the superheat wall too and superheat never develops - and
          // one node per SECTION cannot either: a section's metal must grow
          // and shrink with it, and lumping a moving stretch of tubing into
          // one temperature turns every jitter of a boundary into mixing
          // (measured: 4-13 MW of numerical conduction on the steady Xe-100).
          const oneMetal = state.thermalNodes.get(metalId);
          if (!oneMetal) {
            throw new Error(`[Factory] ${id}: tube metal node missing for moving-boundary split`);
          }
          state.thermalNodes.delete(metalId);
          const nZones = (hxComp as { tubeMetalZones?: number }).tubeMetalZones ?? OTSG_METAL_ZONES;
          if (!(Number.isInteger(nZones) && nZones >= 1)) {
            throw new Error(`[Factory] ${id}: tubeMetalZones must be a positive integer, got ${nZones}`);
          }
          const metalIds = Array.from({ length: nZones }, (_, k) => `${metalId}-z${k + 1}`);
          const bundleTag = nBundles > 1 ? ` Bundle ${b + 1}` : '';
          metalIds.forEach((mid, k) => {
            state.thermalNodes.set(mid, {
              ...oneMetal,
              id: mid,
              label: `${component.label || id}${bundleTag} Tubes, zone ${k + 1} of ${nZones} from feed end`,
              mass: oneMetal.mass / nZones,
              surfaceArea: oneMetal.surfaceArea / nZones,
            });
          });
          // Seed the ONE integrated section - the economizer's (mass,
          // energy) pair - consistently with the node's own bulk state: a
          // liquid start is all subcooled section, so it holds the node's
          // whole inventory AND all of its energy; anything else starts with
          // neither. The rest of the partition (and the node's pressure) is
          // solved from the totals at the first evaluation, so every start
          // is consistent.
          tubeNode.otsg = {
            m1: tubeNode.fluid.phase === 'liquid' ? tubeNode.fluid.mass : 0,
            U1: tubeNode.fluid.phase === 'liquid' ? tubeNode.fluid.internalEnergy : 0,
            heatArea: tubeArea,
            shellNodeId: `${id}-shell`,
            metalNodeIds: metalIds,
            // Parallel bundles split the shell stream between them. Equal
            // bundles occupy equal shares of the shell's free-flow area and so
            // pass equal shares of its mass flow - the gas velocity (and with it
            // the film coefficient) is the same for each, only the carrying
            // capacity mdot*cp each bundle marches against is divided.
            gasShare: 1 / nBundles,
          };
          // Design-point initialization: a preset can hand the bundle its
          // OPERATING partition - pressure, feed and steam temperatures, and
          // where the section boundaries sit - and the factory builds the
          // exact node totals, slug ledger and metal temperatures that
          // partition implies. The design state cannot be expressed through
          // the ordinary {pressure, quality} IC: a boiler holding cold slug
          // under hot steam sits OFF the saturation tie line, and a tie-line
          // start has to spend its first minutes boiling its way to the
          // operating point through the whole startup transient.
          const init = (hxComp as { initialSections?: {
            pressureBar: number; TFeedK: number; TSteamK: number;
            L1: number; L3: number; flowKgs: number;
          } }).initialSections;
          if (init) {
            const P = init.pressureBar * 1e5;
            const sat = saturationAtP(P);
            const uFeed = Water.liquidAt(init.TFeedK, P).specificEnergy;
            const vBarFull = boilingMeanVolume(sat.v_f, sat.v_g, 1);
            const x2Bar = boilingMeanQuality(sat.v_f, sat.v_g, 1);
            const u2Bar = sat.u_f + x2Bar * (sat.u_g - sat.u_f);
            const V = tubeNode.volume;
            const L2 = 1 - init.L1 - init.L3;
            if (!(init.L1 > 0 && init.L3 > 0 && L2 > 0)) {
              throw new Error(`[Factory] ${id}: initialSections needs three positive ` +
                `section fractions, got L1=${init.L1}, L2=${L2}, L3=${init.L3}`);
            }
            // Metal seeds DERIVED from the design duties through the same
            // film equations the operator runs - flat guesses are not an
            // option in either direction: a wall 8 K over saturation where
            // the boiling duty needs 3.7 delivers DOUBLE the design boil-off
            // and the pressure spikes off the point within a second, and a
            // cold metal3 reads below saturation to the superheat pin and
            // dumps the whole superheat section on the first evaluation.
            //   economizer: Q1 = w (h_f - h_feed), spread over the section as
            //     a uniform flux - so the water's ENTHALPY rises linearly from
            //     the feed to saturation and the wall stands a constant film
            //     drop above it (the RAMP, see below);
            //   evaporator: Q2 = w h_fg across its isothermal film;
            //   superheater: the wall that makes the PIN reproduce the mean
            //     steam temperature this partition was built at - partition
            //     stability first, its duty lands within the model's own
            //     approximations.
            const w = init.flowKgs;
            const hFeed = uFeed + P * 0.0012;
            const A1 = init.L1 * tubeArea, A2 = L2 * tubeArea, A3 = init.L3 * tubeArea;
            const CP_STEAM = 3000;
            const Q1 = w * (sat.h_f - hFeed);
            const Q2 = w * (sat.h_g - sat.h_f);
            // A uniform flux puts the stream's ENTHALPY on a straight line, not
            // its temperature: at 165 bar steam's cp is several times larger
            // just off the dome than at the outlet, and water's climbs all the
            // way to saturation, so a line in temperature starts the steam 40 K
            // too hot low in the superheater and the feed 10 K too cold through
            // the economizer - a boiler that then gains water for minutes while
            // it makes up the heat. Both sections are read off the tables along
            // the isobar instead.
            const ramp = (s: number, from: number, len: number) =>
              Math.min(1, Math.max(0, (s - from) / len));
            const shOut = superheatedStateAtPT(P, init.TSteamK);
            const hSteamOut = shOut.u + P * shOut.v;
            const isobar = buildSteamIsobar(P, sat, init.TSteamK);
            const TSteamAt = (s: number) => isobarTempAtH(isobar,
              sat.h_g + (hSteamOut - sat.h_g) * ramp(s, init.L1 + L2, init.L3));
            const TLiquidAt = (s: number) => tempOfSubcooledU(liquidEnergyOfH(
              hFeed + (sat.h_f - hFeed) * ramp(s, 0, init.L1), P), P);
            // What the superheat section holds: the mass and energy of that
            // profile, added up along its length.
            const SH_SLICES = 32;
            let rho3 = 0, rhoU3 = 0;
            for (let i = 0; i < SH_SLICES; i++) {
              const T = TSteamAt(init.L1 + L2 + init.L3 * (i + 0.5) / SH_SLICES);
              const v = isobarAt(isobar, 'v', T);
              rho3 += 1 / v / SH_SLICES;
              rhoU3 += isobarAt(isobar, 'u', T) / v / SH_SLICES;
            }
            const u3Bar = rhoU3 / rho3;
            const TMean3 = isobarTempAtU(isobar, u3Bar);
            // The evaporator's wall sits exactly the superheat above saturation
            // that its own flow-boiling film needs to pass Q2 over A2 - the
            // SAME correlation the operator's duty pass runs
            // (tubeFlowBoilingFilm, inverted by tubeBoilingSuperheatForFlux),
            // on this bundle's own mass flux, bore and length-mean quality.
            // Seeding against a different film than the one the plant then
            // simulates with is what makes a design point not be one: the
            // comment above is about exactly this, and the flat
            // H_TUBE_BOILING this used to divide by is about right for a
            // helical boiler at 165 bar and wrong for every other boiler a
            // user builds.
            // One bore over the whole tube here (see otsgSteamFilmConductance),
            // so the boiling span's bore is the tube's and the scaling below is
            // unity - it is kept so that the per-elevation bore only has to
            // change this one assignment if it ever arrives.
            const boilBore = tubeNode.hydraulicDiameter;
            const boilFlowArea = tubeNode.flowArea *
              (boilBore / tubeNode.hydraulicDiameter) ** 2;
            const Tm2 = sat.T + tubeBoilingSuperheatForFlux(
              Q2 / A2, P, 0.5, w / boilFlowArea, boilBore);
            // The superheater's and the economizer's films are the SAME
            // combined forced-plus-still coefficients the operator's duty pass
            // runs (tubeSinglePhaseFilm) on this bundle's own bore, mass flux
            // and section state - not the flat H_TUBE_STEAM / H_TUBE_LIQUID
            // this used to divide by. Seeding against a different film than
            // the plant is simulated with is what makes a design point not be
            // one, and the two disagree by about seven times: the real films
            // are near 10 kW/m2-K, so the wall drop the design duty needs is
            // 2-3 K, where the constants asked for 23 K on the economizer and
            // 50 K on the superheater - so the plant started every run with
            // its metal tens of kelvin from where its own films put it.
            // With the films it is now seeded against, the first duty pass
            // comes back close to the duty the partition was built for, which
            // is what makes it a design point.
            // One bore over the whole tube (see otsgSteamFilmConductance); the
            // scaling below stays so only this assignment changes if the
            // per-elevation bore arrives.
            const shBore = tubeNode.hydraulicDiameter;
            const shFlowArea = tubeNode.flowArea *
              (shBore / tubeNode.hydraulicDiameter) ** 2;
            const h3 = tubeSinglePhaseFilm(
              TMean3, rho3, CP_STEAM, waterThermalConductivity(TMean3, rho3),
              w / shFlowArea, shBore);
            const hA3 = h3.full * A3;
            // THE SUPERHEATER WALL RAMPS, for the same reason the economizer's
            // does (see below) and with more riding on it. The steam section's
            // SHAPE is marched off this metal (marchSteamStreams), and the
            // outlet temperature the plant publishes - what a feed controller
            // on otsg-outlet-temperature senses - is the LAST POINT of that
            // march. Steam cannot leave hotter than the wall it last touched,
            // so a flat seed caps the outlet at the wall however much energy
            // the section stores: a bundle seeded for 565 C steam published
            // 465 C from its first evaluation, because 465 C was the flat wall
            // that reproduced the section's MEAN. That handed the feed loop a
            // 100 K error at t=0 on a plant that was supposed to start at its
            // design point, and the recovery took an hour of plant time.
            //
            // Same construction as the economizer: the steam's own rise from
            // saturation to the design outlet, with a constant film drop above
            // it, so the metal at the steam end is hot enough to hand over the
            // steam the design point asks for.
            const Q3 = w * (hSteamOut - sat.h_g);
            const dTFilm3 = Q3 / hA3;
            const TWall3At = (s: number) => TSteamAt(s) + dTFilm3;
            // THE ECONOMIZER WALL RAMPS, and it has to: the section's SHAPE is
            // read off this metal (marchLiquidStreams, fitLiquidShape), so a
            // flat seed hands the closure a uniform profile, the ledger starts
            // on the uniform shape's mean, and the first minutes of every run
            // are the pair and the metal finding the ramp they should have been
            // built with. (Measured before this change, the profile's cold end
            // dipped tens of kJ/kg under the feed for a minute or two while
            // they settled, which is the whole reason the ledger check needed a
            // persistence window.) A uniform flux puts the water's enthalpy on a
            // straight line from the feed to saturation and the wall a constant
            // film drop above it, which is the same Q1 the mean-stream form
            // carried, distributed instead of averaged.
            // The economizer's own combined film, on its own mean state and
            // the bore it occupies (the feed end).
            const ecoBore = tubeNode.hydraulicDiameter;
            const ecoFlowArea = tubeNode.flowArea *
              (ecoBore / tubeNode.hydraulicDiameter) ** 2;
            const T1Mean = TLiquidAt(0.5 * init.L1);
            const h1 = tubeSinglePhaseFilm(
              T1Mean, Water.liquidAt(T1Mean, P).density,
              Water.liquidSpecificHeat(T1Mean), Water.liquidThermalConductivity(T1Mean),
              w / ecoFlowArea, ecoBore);
            const dTFilm1 = Q1 / (h1.full * A1);
            // The first wall pin is built BEFORE any duty pass has run, so it
            // reads these from the cache rather than falling back to the flat
            // constants - which would place the superheat section's
            // temperature with a film seven times too small and hand the first
            // evaluation a section tens of kelvin off its own metal.
            tubeNode.otsg!.hLiquidFilm = h1.full;
            tubeNode.otsg!.hSteamFilm = h3.full;
            // Where that puts the wall above saturation it boils too, and passes
            // the same flux at a smaller difference (tubeSubcooledBoilingFilm).
            const TWall1At = (s: number) => {
              const TL = TLiquidAt(s), flux = Q1 / A1;
              let lo = TL, hi = TL + dTFilm1;
              if (hi <= sat.T) return hi;
              for (let i = 0; i < 50; i++) {
                const T = 0.5 * (lo + hi), dT = T - sat.T;
                const q = h1.full * (T - TL) +
                  tubeSubcooledBoilingFilm(P, w / ecoFlowArea, ecoBore, dT) * dT;
                if (q < flux) lo = T; else hi = T;
              }
              return 0.5 * (lo + hi);
            };
            // Each zone takes the section walls it lies under, by length.
            const seedOv = otsgZoneOverlaps([init.L1, L2, init.L3], nZones);
            const seedZoneTemps = metalIds.map((mid, k) => {
              const [o1, o2, o3] = seedOv[k];
              // The economizer's own wall at this zone's mid-height, so the
              // ramp is sampled where the zone is rather than at its edge.
              const T = (o1 * TWall1At((k + 0.5) / nZones) + o2 * Tm2 +
                o3 * TWall3At((k + 0.5) / nZones)) / (o1 + o2 + o3);
              state.thermalNodes.get(mid)!.temperature = T;
              return T;
            });
            // The economizer's ledger comes from its own march over that wall,
            // believed outright (shift zero): the section holds what a stream
            // of the design feed crossing this metal leaves behind. So the
            // first evaluation's fit returns the same profile it was seeded
            // from, and the design point is an equilibrium of the integrated
            // pair AND its shape - not just of its mass.
            const seedTrace = { s: [] as number[], T: [] as number[], w: [] as number[] };
            marchLiquidStreams(seedZoneTemps, economizerOverlaps(nZones, init.L1),
              h1.full * tubeArea, [{ zone: 0, W: w, h: hFeed }], sat.T, sat.T, P, seedTrace);
            const seedProfile = liquidProfileAtShift(seedTrace.T, seedTrace.s, 0, sat.u_f, P, seedTrace.w);
            const u1b = seedProfile.uBar;
            const v1 = seedProfile.vBar;
            const m1 = (init.L1 * V) / v1;
            const m2 = (L2 * V) / vBarFull;
            const m3 = init.L3 * V * rho3;
            tubeNode.fluid.mass = m1 + m2 + m3;
            tubeNode.fluid.internalEnergy = m1 * u1b + m2 * u2Bar + m3 * u3Bar;
            tubeNode.fluid.pressure = P;
            tubeNode.fluid.temperature = sat.T;
            tubeNode.fluid.phase = 'two-phase';
            tubeNode.fluid.quality = (m2 * x2Bar + m3) / (m1 + m2 + m3);
            tubeNode.otsg!.m1 = m1;
            tubeNode.otsg!.U1 = m1 * u1b;
            console.log(`[Factory] ${tubeNodeId}: design-point partition seeded - ` +
              `${(P / 1e5).toFixed(0)} bar, sections ${m1.toFixed(0)}/${m2.toFixed(0)}/${m3.toFixed(0)} kg ` +
              `(${(100 * init.L1).toFixed(0)}/${(100 * L2).toFixed(0)}/${(100 * init.L3).toFixed(0)}% by length), ` +
              `steam to ${(init.TSteamK - 273.15).toFixed(0)} C, walls ` +
              `${(TWall1At(0) - 273.15).toFixed(0)}-${(TWall1At(init.L1) - 273.15).toFixed(0)}/` +
              `${(Tm2 - 273.15).toFixed(0)}/` +
              `${(TWall3At(init.L1 + L2) - 273.15).toFixed(0)}-${(TWall3At(1) - 273.15).toFixed(0)} C ` +
              `for ${(Q1 / 1e6).toFixed(0)}/${(Q2 / 1e6).toFixed(0)}/${(Q3 / 1e6).toFixed(0)} MW ` +
              `at ${w.toFixed(0)} kg/s; ` +
              `economizer profile ${(seedProfile.uCold / 1e3).toFixed(0)} -> ` +
              `${(seedProfile.uHot / 1e3).toFixed(0)} kJ/kg, mean ${(u1b / 1e3).toFixed(0)} ` +
              `(feed ${(uFeed / 1e3).toFixed(0)}), vRatio ${seedProfile.vRatio.toFixed(4)}`);
          }
          console.log(`[Factory] ${tubeNodeId}: moving-boundary OTSG tube side ` +
            `(${tubeArea.toFixed(0)} m2, ${tubeNode.fluid.mass.toFixed(0)} kg initial inventory` +
            `${nBundles > 1 ? `, ${(100 / nBundles).toFixed(0)}% of the shell flow` : ''})`);
        } else if (hxComp.tubeModel === 'sectioned') {
          addSectionedBundle(component, b, state);
        } else {

        state.convectionConnections.push({
          id: `convection-${tubeNodeId}`,
          thermalNodeId: metalId,
          flowNodeId: tubeNodeId,
          // The tube side sees the BORE, not the outer diameter. This was a
          // flat `tubeArea * 0.9` - a hard-coded stand-in for a diameter
          // hxTubeInnerDiameter already supplies, and wrong in the same
          // direction every time it was used, since that puts an unstepped
          // tube's bore at 0.88 x OD.
          surfaceArea: Math.PI * hxTubeInnerDiameter(tubeOD) * tubeLength
            * (hxComp.tubeCount || 1000) / nBundles,
          characteristicDiameter: tubeOD,
        });
        state.convectionConnections.push({
          id: `convection-${metalId}-shell`,
          thermalNodeId: metalId,
          flowNodeId: `${id}-shell`,
          obstacle: true,
          surfaceArea: tubeArea,
          characteristicDiameter: tubeOD,
          tubeBottomElevation: 0.3, // m - tubes start slightly above shell bottom
          tubeHeight: hxHeight - 0.6, // m - tubes extend through most of shell height
        });
        }
      }
    }

    // Create thermal node, annulus flow node, and convection connections for cross-vessels
    // Like HX: inner pipe and annulus are separate flow nodes with thermal coupling
    if (component.type === 'crossVessel') {
      const cv = component as any;
      // Create annulus flow node (like HX shell)
      const annulusNode = createCrossVesselAnnulusNode(component);
      state.flowNodes.set(annulusNode.id, annulusNode);

      // The two sections of a coaxial duct are NOT the same length. `length`
      // is the run between the two vessel walls, and that is all the annulus
      // spans: the cold return leaves the annulus at the RPV wall into the
      // downcomer and enters it at the SG wall. The hot inner pipe keeps
      // going on both sides - from the core outlet plenum at the reactor
      // vessel's centerline, through the RPV wall, across the gap, through
      // the SG wall, to the bundle inlet at the SG's centerline. So its
      // length is the gap plus the radius of each vessel it joins, derived
      // here from the connected components (a core barrel resolves to the
      // vessel that contains it, as the lower-head logic above already does).
      // This is real inventory: on the Xe-100 the 7 m gap becomes a 10.7 m
      // hot duct, +53% helium in the plant's smallest transit node - the
      // node whose ~0.2 s residence time sets the material Courant ceiling.
      const innerLength = crossVesselInnerLength(id, cv, plantState);
      const innerNode = state.flowNodes.get(`${id}-inner`);
      if (!innerNode) {
        throw new Error(`[Factory] CrossVessel ${id}: inner flow node '${id}-inner' missing when sizing the hot duct`);
      }
      if (innerLength !== cv.length) {
        // Scale the node built from `length` at constant intensive state, the
        // same way the pipe-inventory lumping pass does.
        const factor = innerLength / cv.length;
        innerNode.volume *= factor;
        innerNode.fluid.mass *= factor;
        innerNode.fluid.internalEnergy *= factor;
        // ...and its vapour space with it: left at the `length` value, the
        // gas was priced over 5 m3 of a 7.9 m3 Xe-100 duct - 95 bar of
        // helium in a 60 bar node (nodeGasVolume feeds the pressure solve)
        if (innerNode.fluid.gasVolume !== undefined) innerNode.fluid.gasVolume *= factor;
        if (innerNode.fluid.ncg) {
          for (const species of Object.keys(innerNode.fluid.ncg)) {
            innerNode.fluid.ncg[species as keyof typeof innerNode.fluid.ncg]! *= factor;
          }
        }
      }

      // Create thermal node for the inner pipe wall. The liner runs the full
      // hot-duct length; only the gap portion of its outer face sees the
      // annulus (the in-vessel portions face the vessels' own gas and are
      // left adiabatic here - the liner is insulated in the real machine,
      // and this is the smaller of its two faces' couplings).
      // With hot-duct insulation the gas wets the insulation's face at the
      // gas bore, and the insulation's resistance sits between that film
      // and the pipe metal (seriesResistance on the inner coupling).
      const insulation = crossVesselInsulation(cv);
      const innerRadius = cv.innerDiameter / 2;
      const outerRadius = innerRadius + cv.innerWallThickness;
      const innerSurfaceArea = Math.PI * insulation.gasBore * innerLength;  // Gas-wetted surface, full duct
      const outerSurfaceArea = 2 * Math.PI * outerRadius * cv.length;    // Outer surface facing the annulus

      // Pipe wall thermal properties (steel). Density is the shared one now:
      // this site had 7800 kg/m3 where the rest of the factory used 7850, so
      // a hot duct's liner weighed 0.6% less than the same steel anywhere else
      // for no reason other than having been typed in separately.
      const steelDensity = SOLID_DENSITY['carbon-steel'];
      const wallVolume = Math.PI * (outerRadius * outerRadius - innerRadius * innerRadius) * innerLength;
      const wallMass = wallVolume * steelDensity;

      // Initial wall temperature - average of hot and cold side. Behind
      // insulation the metal has the whole of that resistance between it and
      // the hot gas and only a film to the annulus, so it runs with the annulus.
      const hotTemp = cv.fluid?.temperature || 593;  // Hot leg temp
      const coldTemp = cv.annulusFluid?.temperature || 565;  // Cold leg/annulus temp
      const wallTemp = insulation.resistance > 0 ? coldTemp : (hotTemp + coldTemp) / 2;

      const cvThermalNode: ThermalNode = {
        id: `${id}-wall`,
        label: `${component.label || 'Cross-Vessel'} Wall`,
        temperature: wallTemp,
        mass: wallMass,
        // A hot-duct liner is the one place in the model where the alloy is
        // genuinely not carbon steel - it runs at 750 C, which is why it is
        // Alloy 800H in a real HTGR. Its THERMAL properties are still
        // austenitic-stainless-like (nickel alloys and austenitic steels share
        // the rising-k, no-magnetic-transition behaviour, and differ from each
        // other by far less than either differs from carbon steel), so that is
        // the correlation used. Its STRUCTURAL properties come from
        // MATERIALS['alloy-800h'] where the component declares it.
        ...solidNodeProperties('stainless-steel', wallTemp),
        characteristicLength: cv.innerWallThickness,
        surfaceArea: innerSurfaceArea + outerSurfaceArea,
        heatGeneration: 0,
        maxTemperature: 900,  // K - typical steel limit
      };
      state.thermalNodes.set(cvThermalNode.id, cvThermalNode);

      // Convection from inner hot flow to wall
      state.convectionConnections.push({
        id: `convection-${id}-inner`,
        thermalNodeId: `${id}-wall`,
        flowNodeId: `${id}-inner`,  // Inner pipe flow node
        surfaceArea: innerSurfaceArea,
        ...(insulation.resistance > 0 ? { seriesResistance: insulation.resistance } : {}),
      });

      // Convection from wall to annulus
      state.convectionConnections.push({
        id: `convection-${id}-annulus`,
        thermalNodeId: `${id}-wall`,
        flowNodeId: `${id}-annulus`,  // Annulus flow node
        surfaceArea: outerSurfaceArea,
      });

      console.log(`[Factory] CrossVessel ${id}: created inner pipe and annulus flow nodes with thermal coupling ` +
        `(hot duct ${innerLength.toFixed(2)} m centerline-to-centerline, annulus ${cv.length} m wall-to-wall)`);
    }

    // Turbine-driven pumps: the base flow node (component id) is the steam
    // path through the drive turbine; the pumped fluid needs its own node.
    // The pump speed follows steam flow (see PumpSpeedRateOperator), so the
    // assembly needs no electrical supply - steam admission is throttled by
    // the governorValve on the steam node.
    if (component.type === 'turbine-driven-pump') {
      const tdPump = component as any;
      const pumpNodeId = `${id}-pump`;
      const waterTemp = 300;
      const waterPressure = Math.max(1e5, MIN_STEAM_PRESSURE_PA);
      state.flowNodes.set(pumpNodeId, {
        id: pumpNodeId,
        label: `${component.label || 'TD Pump'} (pump side)`,
        fluid: createFluidState(waterTemp, waterPressure, 'liquid', 0, 0.3),
        volume: 0.3,
        hydraulicDiameter: 0.3,
        flowArea: 0.07,
        height: 0,
        elevation: absoluteBase(component),
        position: { x: component.position.x, y: component.position.y },
        groundHeight: terrainHeightAt(buildTerrain, component.position),
      });

      // Steam admission: initial governor position from the component
      const steamNode = state.flowNodes.get(id);
      if (steamNode) {
        steamNode.governorValve = tdPump.governorValve ?? 0;
      }

      const ratedSteamFlow = tdPump.ratedSteamFlow;
      if (!(ratedSteamFlow > 0)) {
        throw new Error(
          `[Factory] Turbine-driven pump '${id}' has no ratedSteamFlow - ` +
          `cannot derive pump speed from steam flow`
        );
      }
      const tdRating = {
        ratedHead: tdPump.ratedHead || 500,
        ratedFlow: tdPump.ratedPumpFlow || 100,
        efficiency: tdPump.pumpEfficiency || 0.75,
      };
      state.components.pumps.set(id, {
        id,
        running: tdPump.running ?? true,
        speed: 1.0,
        effectiveSpeed: 0,
        ...tdRating,
        connectedFlowPath: '', // Set when connections are processed
        rampUpTime: 10.0,
        // Its turbine wheel counted as heavy as the motor it stands in for
        inertiaTime: pumpInertiaTime(tdRating, TURBINE_DRIVEN_PUMP_RPM, 0),
        npshRequired: 4,
        motorElevation: absoluteBase(component) + pumpMotorElevation(tdPump),
        pumpType: 'centrifugal',
        steamDriven: { steamNodeId: id, ratedSteamFlow },
      });
      (component as any).simPumpId = id;
      console.log(`[Factory] Turbine-driven pump ${id}: steam node '${id}', pump node '${pumpNodeId}', ` +
        `rated ${tdPump.ratedPumpFlow || 100} kg/s @ ${tdPump.ratedHead || 500} m from ${ratedSteamFlow} kg/s steam`);
    }

    // Create extraction flow nodes for turbine-generators with extraction ports
    if (component.type === 'turbine-generator') {
      const extractionNodes = createTurbineExtractionNodes(component);
      for (const extNode of extractionNodes) {
        state.flowNodes.set(extNode.id, extNode);
      }
      if (extractionNodes.length > 0) {
        console.log(`[Factory] Turbine ${id}: created ${extractionNodes.length} extraction flow nodes`);
      }
    }
  }

  // Second pass: Create flow connections from plant connections.
  // Names come from assignFlowConnectionIds so that two connections joining
  // the same pair of components - a feedwater header feeding two tube bundles
  // of one exchanger - cannot end up sharing one id and aliasing every lookup
  // that resolves a connection by id (pumps, valves, controllers).
  const connectionIds = assignFlowConnectionIds(plantState.connections);
  const coreBeds = singleNodeFuel(plantState, state);
  let connectionIndex = -1;
  for (const connection of plantState.connections) {
    connectionIndex++;
    const flowConnection = createFlowConnectionFromPlantConnection(connection, plantState, state);
    if (flowConnection) {
      if (flowConnection.id !== connectionIds[connectionIndex]) {
        console.log(`[Factory] '${flowConnection.id}' is taken by another connection between ` +
          `the same components - naming this one '${connectionIds[connectionIndex]}'`);
        flowConnection.id = connectionIds[connectionIndex];
      }
      const bed = coreBeds.get(connection);
      if (bed) (flowConnection.frictionPassages ??= []).push(...bed);
      addHeatExchangerTubeFriction(flowConnection, connection, plantState);
      addHeatExchangerShellBundleLoss(flowConnection, connection, plantState);
      addSectionedShellFriction(flowConnection, plantState, state);
      state.flowConnections.push(flowConnection);

      // Link pump to its OUTLET flow connection (where pump is the FROM component)
      // Pump head is added to flow going FROM the pump TO the downstream component
      // We only set connectedFlowPath when pump is the FROM component to ensure
      // pump head is applied in the correct direction
      const fromComponent = plantState.components.get(connection.fromComponentId);
      const toComponent = plantState.components.get(connection.toComponentId);

      // That rule only holds if every pump connection is oriented the way
      // the pump pumps: inlet port on the to-side, outlet port on the
      // from-side. The construction side orients connections by their pump
      // ports (connection-orientation.ts) at creation and on load; a plant
      // that reaches the factory with a line leaving a pump's INLET would
      // have that line taken for the discharge and the pump run backwards -
      // which is exactly what happened before this check existed. Refuse it.
      if (runsAgainstPump(connection, plantState.components)) {
        throw new Error(
          `[Factory] Connection ${connection.fromComponentId}:${connection.fromPortId} -> ` +
          `${connection.toComponentId}:${connection.toPortId} runs against its pump or ice condenser: an inlet ` +
          `port must be the to-side and its outlet port the from-side. Load the plant through the ` +
          `app (or apply orientConnectionByPumpPorts) so it is oriented by its ports.`
        );
      }

      if (fromComponent?.type === 'pump') {
        const pumpState = state.components.pumps.get(fromComponent.id);
        if (pumpState) {
          if (!pumpState.connectedFlowPath) {
            pumpState.connectedFlowPath = flowConnection.id;
          } else {
            // Every line off the outlet is driven by the same impeller, at
            // the head its curve gives for their combined flow.
            (pumpState.branchFlowPaths ??= []).push(flowConnection.id);
          }
        }
      }
      // NOTE: We intentionally do NOT set connectedFlowPath when pump is the TO component
      // because pump head should only be applied on the outlet side

      // Turbine-driven pump: head drives the pump-discharge connection only
      // (the steam-exhaust connection is a passive steam path)
      if (fromComponent?.type === 'turbine-driven-pump' &&
          connection.fromPortId.endsWith('pump-discharge')) {
        const pumpState = state.components.pumps.get(fromComponent.id);
        if (pumpState) {
          if (!pumpState.connectedFlowPath) pumpState.connectedFlowPath = flowConnection.id;
          else (pumpState.branchFlowPaths ??= []).push(flowConnection.id);
        }
      }

      // An ice condenser's doors, and the flaps on its drains: each a check
      // valve on its line, the lower doors letting in and the rest out
      for (const [end, portId] of [[fromComponent, connection.fromPortId], [toComponent, connection.toPortId]] as const) {
        if (end?.type !== 'iceCondenser') continue;
        const port = iceCondenserPortKind(end.id, portId);
        const doors = `${flowConnection.id}-${port}-doors`;
        state.components.checkValves.set(doors, {
          id: doors,
          connectedFlowPath: flowConnection.id,
          crackingPressure: port === 'inlet' ? end.inletDoorPressure : port === 'outlet' ? end.outletDoorPressure : 0,
        });
      }

      // Link valve to its flow connection
      if (fromComponent?.type === 'valve') {
        const fromValve = fromComponent as any;
        if (fromValve.valveType === 'check') {
          const checkValveState = state.components.checkValves.get(fromComponent.id);
          if (checkValveState) {
            checkValveState.connectedFlowPath = flowConnection.id;
          }
        } else {
          const valveState = state.components.valves.get(fromComponent.id);
          if (valveState) {
            valveState.connectedFlowPath = flowConnection.id;
          }
        }
      }
      if (toComponent?.type === 'valve') {
        const toValve = toComponent as any;
        if (toValve.valveType === 'check') {
          const checkValveState = state.components.checkValves.get(toComponent.id);
          if (checkValveState) {
            checkValveState.connectedFlowPath = flowConnection.id;
          }
        } else {
          const valveState = state.components.valves.get(toComponent.id);
          if (valveState) {
            valveState.connectedFlowPath = flowConnection.id;
          }
        }
      }
    }
  }

  // What the lines into a core of several levels start with goes on up from
  // level to level: none of them starts by filling
  for (const component of plantState.components.values()) {
    const grid = coreGrid(component as any);
    if (!grid || grid.single) continue;
    let through = 0;
    for (let a = 0; a + 1 < grid.nLevels; a++) {
      const level = grid.gasNodeIds[a], id = `flow-${level}-${grid.gasNodeIds[a + 1]}`;
      const up = state.flowConnections.find(c => c.id === id);
      if (!up) throw new Error(`[Factory] Core '${component.id}' has no line '${id}' between its levels`);
      for (const c of state.flowConnections) {
        if (c === up || (a > 0 && c.id === `flow-${grid.gasNodeIds[a - 1]}-${level}`)) continue;
        if (c.toNodeId === level) through += c.massFlowRate;
        if (c.fromNodeId === level) through -= c.massFlowRate;
      }
      up.massFlowRate = through;
    }
  }

  placeLinesOnBundles(plantState, state, connectionIds);

  for (const [id, component] of plantState.components) {
    if (component.type === 'pipe') state.flowNodes.get(id)!.fittings = pipeFittings(id, plantState, state);
  }

  // Nozzle rows between a turbine's stages
  fitTurbineStageNozzles(plantState, state);
  // The design-point enthalpy drop of each of those stages, and the blade
  // geometry its efficiency curve is placed against
  stampTurbineStageDesign(plantState, state);
  // A gas turbine's blading as the resistance that sets the loop's pressures
  stampGasTurbineCones(plantState, state);
  // A pump or valve nozzle with no line on it faces what it stands in
  openLoosePortsToSurroundings(plantState, state);
  // Discharge non-return flaps
  fitPumpDischargeChecks(plantState, state);

  // Wall thermal-node pass (EXPERIMENT, env-gated): give pressure-boundary
  // components a real steel wall node - inner convection to their own fluid,
  // outer convection to the containing fluid when containedBy is set. Creep
  // rupture then reads actual metal temperature instead of the lagged fluid
  // proxy, and walls become the passive heat sink they are in reality
  // (containment blowdown response especially). Policies, via WALL_NODES:
  //   'none' (default) - current behavior
  //   'rpv-bui'        - reactor vessels + buildings
  //   'thick'          - + tanks and pipes with wall > WALL_THICK_MIN (25.4mm)
  //   'all'            - + all tanks, pipes, pumps, valves
  // Components with dedicated metal nodes (HX, crossVessel, cores) excluded.
  createWallThermalNodes(plantState, state);
  insulateWalls(plantState, state);

  // Graphite reflectors. Runs after the wall pass because the reflector
  // radiates to the vessel wall node, which does not exist until then.
  createReflectorThermalNodes(plantState, state);

  // Declared radiant surfaces (cavity cooling panels and the like). Same
  // reason for the ordering: both walls have to exist before they can see
  // each other.
  const facing = createRadiantSurfaceConnections(plantState, state);

  // The steel round a core of rods, in sections. After everything that touches it.
  const coreWalls = divideCoreWalls(plantState, state, facing);

  // The concrete round the space over a pool's racks (needs the pool's own node
  // and those of the building it may stand in)
  createPoolStructures(plantState, state);

  // Recombiners: catalyst in the gas of whatever room each stands in
  createRecombiners(plantState, state);

  // MCCI pass: ex-vessel debris bed + basemat for cores whose vessel stands
  // inside a building. Runs after ALL flow nodes exist (the containment may
  // appear later than the vessel in the component list).
  createMcciNodes(plantState, state);

  // Pebble spill pass: heaps for pebbles that drain out of a bed through a
  // break below it. Same ordering reason as MCCI (containers may come later).
  createPebbleSpillNodes(plantState, state);

  // Pipe-inventory lumping pass: flow connections carry no volume of their
  // own, so the fluid that physically sits in the run of pipe a connection
  // represents must be lumped into a node. Small in-line components (valves,
  // pumps, turbine-driven pumps) previously modeled only their bare bodies -
  // acoustic impedance Z = sqrt(K*L/(V*A)) then made any liquid line a
  // water-hammer resonator (kg/s-scale flow noise ringing at tens of bar,
  // burst components, dt collapse). Each such node takes HALF of every
  // adjacent connection's A*L; the large-volume side of a connection (tank,
  // vessel, HX) keeps its geometric volume as before. The fluid state is
  // scaled at constant intensive properties, so the initial condition is
  // unchanged except for holding the piping's inventory. Users cannot set
  // this ringing up by accident: any in-line component automatically owns
  // its share of the piping it is connected to.
  for (const [id, component] of plantState.components) {
    if (component.type !== 'valve' && component.type !== 'pump' &&
        component.type !== 'turbine-driven-pump') continue;
    const nodeIds = component.type === 'turbine-driven-pump'
      ? [id, `${id}-pump`]
      : [id];
    for (const nodeId of nodeIds) {
      const node = state.flowNodes.get(nodeId);
      if (!node || node.isBoundary) continue;
      let pipeVolume = 0;
      for (const conn of state.flowConnections) {
        if (conn.fromNodeId !== nodeId && conn.toNodeId !== nodeId) continue;
        // A stub to a PIPE has no run of its own: its length is borrowed
        // from the pipe it joins, and that pipe's own node already holds the
        // water. Lumping it here counted the run twice - with its lines laid
        // as real pipes, the level-1 sea pump still carried half of both of
        // them in its casing node (11.4 m3), flat at the pump's elevation.
        // A connection that states its own length is a run of its own (a tap
        // off a header) and is lumped as before.
        const otherId = conn.fromNodeId === nodeId ? conn.toNodeId : conn.fromNodeId;
        if (plantState.components.get(otherId)?.type === 'pipe') {
          const stub = plantState.connections.find(pc =>
            (pc.fromComponentId === id && pc.toComponentId === otherId) ||
            (pc.fromComponentId === otherId && pc.toComponentId === id));
          if (stub && stub.length === undefined) continue;
        }
        pipeVolume += conn.flowArea * conn.length / 2;
      }
      if (!(pipeVolume > 0)) continue;
      const factor = (node.volume + pipeVolume) / node.volume;
      node.volume += pipeVolume;
      node.fluid.mass *= factor;
      node.fluid.internalEnergy *= factor;
      // The vapour space scales with the rest: left at the bare body's, a
      // gas-filled circulator priced its helium at 63 bar in a 60 bar node
      if (node.fluid.gasVolume !== undefined) node.fluid.gasVolume *= factor;
      if (node.fluid.ncg) {
        for (const species of Object.keys(node.fluid.ncg)) {
          node.fluid.ncg[species as keyof typeof node.fluid.ncg]! *= factor;
        }
      }
    }
  }

  // Relief/PORV wiring pass: resolve which node the valve senses and which
  // connection it throttles. A relief valve protects the component upstream of
  // its inlet, so it senses the from-node of the connection INTO the valve and
  // throttles the connection OUT of the valve (the generic valve-linking loop
  // above may have left connectedFlowPath pointing at either one).
  for (const [valveId, valveState] of state.components.valves) {
    if (!valveState.relief) continue;
    const inletConn = state.flowConnections.find(c => c.toNodeId === valveId);
    const outletConn = state.flowConnections.find(c => c.fromNodeId === valveId);
    if (!inletConn || !outletConn) {
      throw new Error(
        `[Factory] Relief valve '${valveId}' must have exactly one inlet connection ` +
        `(into the valve, from the protected component) and one outlet connection ` +
        `(from the valve, to the discharge destination). ` +
        `Found inlet=${inletConn?.id ?? 'NONE'}, outlet=${outletConn?.id ?? 'NONE'}`
      );
    }
    valveState.relief.senseNodeId = inletConn.fromNodeId;
    valveState.connectedFlowPath = outletConn.id;
  }

  // Blowout panel wiring pass: a panel senses the differential ACROSS itself,
  // so it needs both of the compartments its connections reach - not one
  // sensed node the way a relief valve does. It throttles its outlet, same as
  // a relief valve.
  for (const [valveId, valveState] of state.components.valves) {
    if (!valveState.blowout) continue;
    const inletConn = state.flowConnections.find(c => c.toNodeId === valveId);
    const outletConn = state.flowConnections.find(c => c.fromNodeId === valveId);
    if (!inletConn || !outletConn) {
      throw new Error(
        `[Factory] Blowout panel '${valveId}' must have exactly one inlet and one ` +
        `outlet connection - it separates two volumes and needs both to know its ` +
        `differential. Found inlet=${inletConn?.id ?? 'NONE'}, outlet=${outletConn?.id ?? 'NONE'}`
      );
    }
    valveState.blowout.fromNodeId = inletConn.fromNodeId;
    valveState.blowout.toNodeId = outletConn.toNodeId;
    valveState.connectedFlowPath = outletConn.id;
  }

  // Third pass: Update pumps/valves with matchUpstream=true to use upstream fluid conditions
  for (const [id, component] of plantState.components) {
    const matchUpstream = (component as any).matchUpstream;
    if (!matchUpstream) continue;
    if (component.type !== 'pump' && component.type !== 'valve') continue;
    // A pump built DRY holds air by design (see the pump node above): there
    // is no liquid in it to match to anything. matchUpstream is the default
    // for every pump the construction UI builds, so without this every dry
    // yard pump with a suction line was quietly rebuilt from its source's
    // BULK fluid - a two-phase tank's liquid-heavy mix, its air thrown away
    // - and started primed, with no air to vent (probe-dry-pump-dewpoint.ts,
    // 'piped': 55 kg of water at 0.017 bar in a 'dry' casing at t=0).
    if (component.type === 'pump' && (component as PumpComponent).initialFill === 'dry') continue;

    // Find upstream component via connections
    // Look for connections where this component is the "to" side (downstream)
    const inletConnection = plantState.connections.find(
      conn => conn.toComponentId === id
    );

    if (inletConnection) {
      const upstreamComponent = plantState.components.get(inletConnection.fromComponentId);
      if (upstreamComponent && upstreamComponent.fluid) {
        const flowNode = state.flowNodes.get(id);
        if (flowNode) {
          const upstreamFluid = upstreamComponent.fluid;
          console.log(`[Factory] ${component.type} ${id}: matching upstream conditions from ${upstreamComponent.label || inletConnection.fromComponentId} ` +
            `(${(upstreamFluid.pressure / 1e5).toFixed(1)} bar, ${(upstreamFluid.temperature - 273.15).toFixed(0)}°C)`);

          // Recreate the fluid state with upstream conditions
          flowNode.fluid = plainStart(id, upstreamFluid, upstreamFluid.phase === 'vapor' ? 0 : 1, flowNode.volume, undefined) ?? createFluidState(
            upstreamFluid.temperature,
            upstreamFluid.pressure,
            upstreamFluid.phase || 'liquid',
            upstreamFluid.quality || 0,
            flowNode.volume,
            // Dry gas upstream is what it carries, not its trace of vapour
            upstreamFluid.phase === 'vapor' ? (upstreamComponent as any).initialNcg : undefined
          );
        }
      }
    }
  }

  // Fourth pass: translate PID controller components. Done after connection
  // processing so actuator/sensor targets (including connection ids and
  // connectedFlowPath links) exist for validation and bumpless-start init.
  for (const [id, component] of plantState.components) {
    if (component.type !== 'controller') continue;
    const ctlComp = component as any;
    if (ctlComp.controllerType !== 'pid') continue; // scram handled at game level, trip logic below
    const pid = ctlComp.pid;
    if (!pid || !pid.sensor || !pid.actuator || pid.setpoint === undefined) {
      throw new Error(
        `[Factory] PID controller '${id}' is missing its pid config (sensor/actuator/setpoint)`
      );
    }

    // Initialize lastOutput from the actuator's actual initial state so the
    // controller starts bumplessly instead of slewing from 0.
    let initialOutput: number;
    switch (pid.actuator.kind) {
      case 'valve-position': {
        const v = state.components.valves.get(pid.actuator.targetId);
        if (!v) throw new Error(`[Factory] PID controller '${id}': valve '${pid.actuator.targetId}' not found`);
        initialOutput = v.position;
        break;
      }
      case 'pump-speed': {
        const p = state.components.pumps.get(pid.actuator.targetId);
        if (!p) throw new Error(`[Factory] PID controller '${id}': pump '${pid.actuator.targetId}' not found`);
        if (p.shaftTurbineId) {
          throw new Error(`[Factory] PID controller '${id}' sets the speed of '${p.id}', which has none of its own: ` +
            `it is on the shaft of '${p.shaftTurbineId}'.`);
        }
        initialOutput = p.speed;
        break;
      }
      case 'governor-valve': {
        const n = state.flowNodes.get(pid.actuator.targetId);
        if (!n) throw new Error(`[Factory] PID controller '${id}': flow node '${pid.actuator.targetId}' not found`);
        initialOutput = n.governorValve ?? 1;
        break;
      }
      case 'heater-power': {
        const n = state.flowNodes.get(pid.actuator.targetId);
        if (!n) throw new Error(`[Factory] PID controller '${id}': flow node '${pid.actuator.targetId}' not found`);
        initialOutput = n.heaterPower ?? 0;
        break;
      }
      case 'control-rods': {
        initialOutput = state.neutronics.controlRodPosition;
        break;
      }
      default:
        throw new Error(`[Factory] PID controller '${id}': unknown actuator kind '${pid.actuator.kind}'`);
    }

    state.components.controllers.set(id, {
      id,
      label: component.label || id,
      mode: pid.mode ?? 'auto',
      // Passed through whole, not rebuilt field by field: a measurement can be
      // an EXPRESSION over signals (see ControllerSignal), and picking out
      // kind/targetId would silently flatten one to a sensor pointing nowhere.
      sensor: pid.sensor,
      setpoint: pid.setpoint,
      feedforward: pid.feedforward
        ? { kind: pid.feedforward.kind, targetId: pid.feedforward.targetId }
        : undefined,
      actuator: {
        kind: pid.actuator.kind,
        targetId: pid.actuator.targetId,
        min: pid.actuator.min ?? 0,
        max: pid.actuator.max ?? 1,
        rateLimit: pid.actuator.rateLimit ?? 0.1,
      },
      aggressiveness: pid.aggressiveness ?? 1,
      // Loop cadence is plant engineering, not solver detail: a once-through
      // boiler's pressure loop needs ~0.1 s scans (Benson-class EHC) while a
      // tank level can idle at seconds - so the preset gets to say.
      scanPeriod: pid.scanPeriod,
      powerLimit: pid.powerLimit,
      invert: pid.invert,
      gains: pid.gains ? { ...pid.gains } : undefined,
      manualOutput: pid.manualOutput,
      lastOutput: initialOutput,
      lastError: 0,
      // Where the device is set to start is what the loop is taken to need of
      // it. Worked back from the first error instead, it would come of a gain
      // read off a plant with nothing flowing yet.
      integral: pid.mode === 'manual' ? undefined : initialOutput,
    });
    console.log(`[Factory] PID controller '${id}': ${describeControllerSignal(pid.sensor)} -> ` +
      `${pid.actuator.kind}(${pid.actuator.targetId}), ` +
      `setpoint=${describeControllerSignal(pid.setpoint)}`);
  }

  // Trip logic, once everything it may watch or move is there
  for (const [id, component] of plantState.components) {
    if (component.type !== 'controller' || component.controllerType !== 'trip') continue;
    const logic = tripLogicState(id, component.label || id, component.trip, state);
    (state.components.trips ??= new Map()).set(id, logic);
  }
  for (const t of state.components.trips?.values() ?? []) checkTripTargets(state, t);

  // Add atmosphere node for LOCA scenarios
  state.flowNodes.set('atmosphere', createAtmosphereNode());

  // Initialize burst states for pressurized components
  initializeBurstStates(plantState, state);
  for (const [id, sections] of coreWalls) {
    const wall = state.burstStates?.get(id);
    if (wall) wall.wallSections = sections;
  }

  // Fold in-line valve bodies into the neighbour on the open side of their
  // seat (collapse-valves.ts). Last, because it rewrites the flow graph and
  // re-points what named the nodes it removes: the valve metal's convection
  // link, the wall's burst state, any controller that measured the body. It
  // therefore needs all of those to exist, and the connection-endpoint check
  // below then validates the graph it actually leaves behind.
  //
  // Here rather than at the call sites because live-edit and resume build a
  // REFERENCE plant and compare it node-for-node against the live state; fold
  // in only some builds and every transplant mismatches.
  const valveFold = collapseInlineValves(state);
  if (valveFold.collapsed.length > 0 || valveFold.kept.length > 0) {
    console.log(
      `[Factory] Folded ${valveFold.collapsed.length} in-line valve ` +
      `${valveFold.collapsed.length === 1 ? 'body' : 'bodies'} into their neighbours` +
      (valveFold.kept.length > 0 ? `, kept ${valveFold.kept.length}` : ''));
    for (const c of valveFold.collapsed) {
      console.log(`[Factory]   ${c.valveId} -> ${c.hostId} (${c.volume.toFixed(4)} m3${c.dropped ? ', dropped' : ''})`);
    }
    for (const k of valveFold.kept) {
      console.log(`[Factory]   kept ${k.valveId}: ${k.reason}`);
    }
  }

  // Buildings' leaks and blowout panels. After the fold, which is about valve
  // bodies: a panel has none.
  for (const [id, component] of plantState.components) {
    if (component.type !== 'building') continue;
    const rooms = buildingRoomsOf(component).map(r => state.flowNodes.get(`${id}${r.suffix}`)!);
    openBuilding(component as Parameters<typeof openBuilding>[0], rooms, rooms[0].containerId ?? ENVIRONMENT_NODE_ID, state, drawStrengthFactor,
      plantState.ambient?.windSpeed ?? DEFAULT_WIND);
  }

  // Every flow connection must reference nodes that exist. The solvers all
  // skip connections with missing endpoints, so a bad node id doesn't crash -
  // it produces a line that silently carries nothing (this is exactly how
  // construction-built turbine exhausts were inert for months). Fail loudly
  // instead.
  for (const conn of state.flowConnections) {
    for (const nodeId of [conn.fromNodeId, conn.toNodeId]) {
      if (!state.flowNodes.has(nodeId)) {
        throw new Error(
          `[Factory] Flow connection '${conn.id}' references node '${nodeId}', which does ` +
          `not exist. This means a plant connection was mapped to the wrong flow node - ` +
          `the line would silently carry no flow.`
        );
      }
    }
  }

  // Timed accident sequence, if the preset ships one
  // Vessels whose water and steam each have a temperature of their own
  for (const component of plantState.components.values()) {
    if (!(component as { twoRegions?: boolean }).twoRegions) continue;
    const node = state.flowNodes.get(component.id);
    if (component.type !== 'tank' || !node) throw new Error(`[Factory] '${component.id}': only a tank can have two regions`);
    startLayers(node);
  }

  addRodDrives(state, state.neutronics, plantState.components.get(state.neutronics.coreId ?? '')?.label ?? 'Core');
  state.scenario = initScenarioState(plantState.scenario);
  if (plantState.consequences?.enabled) state.releaseLog = createReleaseLog(state);

  // Electrical network, when the plant uses it: solved once here so the very
  // first step already knows which motors have power. A motor that has none
  // is not turning when the plant is loaded, whatever its switch says.
  state.electrical = buildElectricalState(plantState);
  if (state.electrical) {
    solveElectrical(state, 0);
    for (const pump of state.components.pumps.values()) {
      if (pump.powered === false) pump.effectiveSpeed = 0;
    }
  }

  console.log(`[Simulation] Created simulation with ${state.flowNodes.size} flow nodes, ${state.flowConnections.length} connections, ${state.thermalNodes.size} thermal nodes`);

  return state;
}

/**
 * Create a flow node from a plant component
 */
/**
 * The rooms of a building component, from its floors. One room with an empty
 * suffix when it has none, which is every building that predates floors.
 *
 * Here rather than inline because the node pass, the connection pass, the
 * wall pass and the burst pass all need the same division, and they must not
 * disagree about it - a room the burst check does not know exists is a face
 * with no load, and a room the connection pass does not know exists is a
 * sealed volume.
 */
function buildingRoomsOf(component: PlantComponent): BuildingRoom[] {
  const b = component as any;
  return buildingRooms({
    elevation: absoluteBase(component),
    height: b.height,
    floors: b.floors,
    floorThickness: b.floorThickness,
    label: component.label || component.id,
  });
}

/**
 * The node id for a point at `localElevation` up a building - the room that
 * elevation falls in. Connection elevations are LOCAL to the component's base
 * (pointOf / nodePortElevation), so this adds the base before asking.
 */
function buildingRoomNodeIdAt(component: PlantComponent, localElevation: number | undefined): string {
  const rooms = buildingRoomsOf(component);
  if (rooms.length === 1) return component.id;
  const base = absoluteBase(component);
  // A port with no elevation of its own sits at mid-height of the building,
  // the same convention nodePortElevation uses for a node
  const absolute = base + (localElevation ?? (component as any).height / 2);
  return `${component.id}${roomAt(rooms, absolute).suffix}`;
}

/**
 * Which of a container's fluid nodes a component standing inside it opens
 * into, breaks into, and has its outer face cooled by.
 *
 * For anything but a divided building that is the container's one node. For a
 * divided building it is the room the component's BASE sits in - Erick's call,
 * and the only choice that is stable for something tall, since a component's
 * base does not move when the building is re-floored around it.
 *
 * A component that spans more than one room is reported rather than refused.
 * Refusing would be wrong: a reactor vessel genuinely does stand through a
 * floor in some plants, and the model has no way to put one component's
 * pressure boundary in two rooms at once. But it is worth saying out loud,
 * because the rooms it is NOT assigned to will not see its heat.
 */
function containerNodeIdFor(
  component: PlantComponent,
  container: PlantComponent,
  state: SimulationState
): string {
  const fallback = (container as any).simNodeId || container.id;
  if (container.type !== 'building') return fallback;
  const rooms = buildingRoomsOf(container);
  if (rooms.length === 1) return fallback;

  // A pipe's own elevation is that of the end it was laid from; its base is its lower end
  const ends = [absoluteBase(component)];
  if (component.type === 'pipe') {
    const pipe = component as any;
    ends.push(terrainHeightAt(buildTerrain, pipe.endPosition ?? pipe.position) + (pipe.endElevation ?? pipe.elevation ?? 0));
  }
  const base = Math.min(...ends);
  const room = roomAt(rooms, base);
  const top = Math.max(...ends) + ((component as any).height ?? 0);
  if (top > room.top) {
    const spanned = rooms.filter(r => r.bottom < top && r.top > base).map(r => r.index);
    console.log(
      `[Factory] ${component.id} stands ${base.toFixed(2)}-${top.toFixed(2)} m inside ` +
      `'${container.id}', spanning rooms ${spanned.join(', ')}. It is placed in room ` +
      `${room.index} by its base; the rooms above it will not see its heat or take its break.`);
  }
  const id = `${container.id}${room.suffix}`;
  return state.flowNodes.has(id) ? id : fallback;
}

/**
 * `room` is for buildings divided by floors: the node is built for that room's
 * own slice of the building rather than the whole envelope. Passing none is
 * the same as passing the single room an undivided building has, so every
 * other component type ignores it.
 *
 * `coreBarrel` is for reactor vessels: the barrel standing in this one, which
 * is what the vessel's own node does not contain.
 */
/**
 * What stands inside a tank and takes up room there: heat exchangers and
 * separator banks, with heights above the tank's floor. A tank that states
 * its own volume has already said what room there is. And the ice condenser
 * standing in a building (or in one `room` of it).
 */
function tankContents(tank: PlantComponent, plantState: PlantState, room?: BuildingRoom): NonNullable<FlowNode['internalObstructions']> {
  if (tank.type === 'building') {
    // Only an ice condenser is taken out of a building: it is a space of its
    // own, a fifth of the containment it stands in
    const [floor, height] = room ? [room.bottom, room.height] : [absoluteBase(tank), tank.height];
    const out: NonNullable<FlowNode['internalObstructions']> = [];
    for (const c of plantState.components.values()) {
      if (c.type !== 'iceCondenser' || c.containedBy !== tank.id) continue;
      const base = absoluteBase(c) - floor;
      const bottom = Math.max(0, base), top = Math.min(height, base + c.height);
      if (top > bottom) out.push({ bottomElevation: bottom, topElevation: top, crossSectionalArea: iceCondenserSizes(c).planArea });
    }
    return out;
  }
  if (tank.type !== 'tank' || (tank as { volume?: number }).volume !== undefined) return [];
  const out: NonNullable<FlowNode['internalObstructions']> = [];
  for (const c of plantState.components.values()) {
    if (c.containedBy !== tank.id) continue;
    let height: number, area: number;
    if (c.type === 'heatExchanger') {
      const wall = hxShellWall(c);
      const D = wall.innerDiameter + 2 * wall.thickness;
      if (hxIsVertical(c)) { height = c.height; area = Math.PI * D * D / 4; }
      else { height = D; area = Math.PI * D / 4 * wall.length; }   // lying down: its volume, spread over its height
    } else if (c.type === 'separator') {
      const D = c.barrelDiameter + 2 * (componentWall(c, c.pressureRating)?.thickness ?? 0);
      height = c.height; area = c.units * Math.PI * D * D / 4;
    } else if (c.type === 'jetPump') {
      height = c.height; area = jetPumpVolume(c) / c.height;
    } else continue;
    const base = (c.elevation ?? 0) - (tank.elevation ?? 0);
    const bottom = Math.max(0, base), top = Math.min(tank.height, base + height);
    if (top > bottom) out.push({ bottomElevation: bottom, topElevation: top, crossSectionalArea: area });
  }
  return out;
}

/**
 * The start of anything filled with a liquid other than water.
 *
 * It is far from boiling, so its pressure says nothing of its temperature, and
 * what stands over it is gas at the pressure given: argon, or the gas given
 * (whose partial pressures then say only what it is a mixture of).
 * `level` is the share of the volume the liquid fills.
 */
function plainStart(
  id: string, fluid: { coolant?: string; temperature?: number; pressure?: number } | undefined, level: number, volume: number,
  gas: NcgPartialPressures | undefined,
): FluidState | undefined {
  if (!fluid?.coolant || coolantById(fluid.coolant) === WATER) return undefined;
  const coolant = coolantById(fluid.coolant), T = fluid.temperature ?? coolant.freezes + 100, P = fluid.pressure ?? 1.5e5;
  // (Set solid is allowed: a run written out with part of it frozen, or a
  // plant that starts by melting its salt)
  if (!(T > coolant.coldest)) {
    throw new Error(`[Factory] '${id}' starts at ${(T - 273.15).toFixed(0)} °C, and ${coolant.name} is modelled down to ` +
      `${(coolant.coldest - 273.15).toFixed(0)} °C`);
  }
  if (level >= 0.999) return createFluidState(T, P, 'liquid', 0, volume, undefined, coolant.id);
  const given = Object.entries(gas ?? {}).filter(([, bar]) => bar! > 0) as [GasSpecies, number][];
  const total = given.reduce((a, [, bar]) => a + bar, 0);
  const over: NcgPartialPressures = total > 0
    ? Object.fromEntries(given.map(([species, bar]) => [species, bar / total * P / 1e5])) : { Ar: P / 1e5 };
  const vapour = coolant.saturatedVaporDensity(T);
  if (level <= 0.001) return createFluidState(T, 0.5 * coolant.saturationPressure(T), 'vapor', 1, volume, over, coolant.id);
  const held = coolant.saturatedLiquidDensity(T) * level, thin = vapour * (1 - level);
  return createFluidState(T, coolant.saturationPressure(T), 'two-phase', thin / (held + thin), volume, over, coolant.id);
}

/** The share of a pipe, pump, valve or exchanger side that such a liquid fills:
 *  all or none by its phase, or what its quality leaves (a void drawn in the
 *  top of a tall one, written out from a run). */
function plainLevel(fluid: { coolant?: string; phase?: string; temperature?: number; quality?: number } | undefined): number {
  if (!fluid?.coolant || fluid.phase !== 'two-phase') return fluid?.phase === 'vapor' ? 0 : 1;
  const c = coolantById(fluid.coolant), T = fluid.temperature ?? c.freezes + 100, x = fluid.quality ?? 0;
  const gas = x / c.saturatedVaporDensity(T), liquid = (1 - x) / c.saturatedLiquidDensity(T);
  return liquid / (gas + liquid);
}

/** Trace heating, where a part has it. */
function traced(component: PlantComponent): Pick<FlowNode, 'traceHeating'> {
  const most = traceRating(component);
  return most > 0 ? { traceHeating: most } : {};
}

function createFlowNodeFromComponent(
  component: PlantComponent,
  room?: BuildingRoom,
  coreBarrel?: CoreBarrelComponent,
  contents: NonNullable<FlowNode['internalObstructions']> = []
): FlowNode | null {
  const elevation = absoluteBase(component);

  switch (component.type) {
    case 'separator':
    case 'jetPump':
    case 'tank': {
      const separator = component.type === 'separator' ? component : undefined;
      const jet = component.type === 'jetPump' ? component : undefined, throats = jet && jetPumpAreas(jet);
      const tank = component as any;
      // Use stored volume if available (e.g., for reactor vessel regions),
      // otherwise calculate from dimensions (cylindrical approximation)
      const volume = separator ? separatorVolume(separator) : jet ? jetPumpVolume(jet) : tank.volume !== undefined
        ? tank.volume
        : Math.PI * Math.pow(tank.width / 2, 2) * tank.height
          - contents.reduce((v, o) => v + o.crossSectionalArea * (o.topElevation - o.bottomElevation), 0);
      if (!(volume > 0)) {
        throw new Error(`[Factory] '${component.id}': what stands inside it takes up more room than it has.`);
      }

      // Use fillLevel to determine the liquid/vapor split
      // fillLevel is 0-1, default to 1.0 (full) if not specified
      const fillLevel = tank.fillLevel !== undefined ? tank.fillLevel : 1.0;

      // Get NCG initial conditions if specified (partial pressures in bar)
      const ncg: NcgPartialPressures | undefined = tank.initialNcg;

      let fluid: FluidState;

      const plain = plainStart(component.id, tank.fluid, fillLevel, volume, ncg);
      if (plain) {
        fluid = plain;
      } else if (fillLevel >= 0.999) {
        // Fully liquid - use specified pressure and temperature
        // Use ?? to allow 0 pressure (clamped to minimum), || would treat 0 as falsy
        const pressure = startingPressure(tank.fluid, 1e6);
        const temp = tank.fluid?.temperature || 350;
        console.log(`[Factory] Tank ${component.id}: creating LIQUID state at ${pressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'liquid', 0, volume, ncg);
      } else if (fillLevel <= 0.001) {
        // Fully vapor - use specified pressure and temperature
        const pressure = startingPressure(tank.fluid, 1e5);
        const temp = tank.fluid?.temperature || 400;
        console.log(`[Factory] Tank ${component.id}: creating VAPOR state at ${pressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'vapor', 1, volume, ncg);
      } else {
        // Partially filled - two-phase mixture
        // Use the user-specified pressure, derive saturation temperature from it
        const pressure = startingPressure(tank.fluid, 1e6);
        const temp = Water.saturationTemperature(pressure);

        // Calculate quality from fill level (volume fraction to mass fraction)
        // V_liquid = fillLevel * V, V_vapor = (1 - fillLevel) * V
        // m_liquid = rho_f * V_liquid, m_vapor = rho_g * V_vapor
        // quality = m_vapor / (m_liquid + m_vapor)
        const rho_f = Water.saturatedLiquidDensity(temp);
        const rho_g = Water.saturatedVaporDensity(temp);
        const m_liquid = rho_f * fillLevel * volume;
        const m_vapor = rho_g * (1 - fillLevel) * volume;
        const totalMass = m_liquid + m_vapor;
        const quality = m_vapor / totalMass;

        console.log(`[Factory] Tank ${component.id}: creating TWO-PHASE state: fillLevel=${fillLevel}, P=${(pressure/1e5).toFixed(1)} bar, T_sat=${temp.toFixed(0)}K, quality=${quality.toFixed(4)}`);

        // Create fluid state with calculated quality
        fluid = createFluidState(temp, pressure, 'two-phase', quality, volume, ncg);
      }

      return {
        id: component.id,
        label: component.label || 'Tank',
        fluid,
        volume,
        hydraulicDiameter: separator?.barrelDiameter ?? jet?.outletDiameter ?? Math.min(tank.width, tank.height),
        flowArea: separator ? separatorFlowArea(separator) : jet ? volume / jet.height : tank.width * (tank.width || 1),
        height: tank.height,
        elevation,
        ...(contents.length > 0 ? { internalObstructions: contents } : {}),
        ...(jet ? {
          jetPump: {
            nozzleArea: throats!.nozzle, throatArea: throats!.throat,
            nozzleLoss: jet.nozzleLoss, suctionLoss: jet.suctionLoss, diffuserLoss: jet.diffuserLoss,
          },
        } : {}),
        ...(separator ? {
          swirl: {
            units: separator.units, diameter: separator.barrelDiameter,
            vaneTangent: Math.tan(separator.vaneAngle * Math.PI / 180), speed: 0,
          },
        } : {}),
        // Immersion heaters (e.g. pressurizer): capacity bounds any
        // heater-power controller actuator targeting this node
        heaterCapacity: tank.heaterCapacity,
        heaterPower: tank.initialHeaterPower ?? 0,
        ...traced(component),
      };
    }

    case 'pipe': {
      const pipe = component as any;
      const radius = pipe.diameter / 2;
      // Standing full of pebbles, it has only the gaps between them for fluid
      const volume = Math.PI * radius * radius * pipe.length * (pipe.pebbleChute ? PEBBLE_BED_VOID_FRACTION : 1);
      const pressure = startingPressure(pipe.fluid, 1e6);
      const phase = pipe.fluid?.phase || 'liquid';
      const quality = pipe.fluid?.quality ?? 0;

      // For two-phase, use saturation temperature from pressure
      // For single-phase, use specified temperature
      const temp = phase === 'two-phase'
        ? Water.saturationTemperature(pressure)
        : (pipe.fluid?.temperature || 350);

      // Get NCG initial conditions if specified (partial pressures in bar)
      const ncg: NcgPartialPressures | undefined = pipe.initialNcg;

      console.log(`[Factory] Pipe ${component.id}: creating ${phase} state at ${(pressure/1e5).toFixed(1)} bar, ${temp.toFixed(0)}K, quality=${quality.toFixed(2)}`);

      // A pipe is well mixed - no internal height, so no internal head and
      // no stratification - which makes it a point, and that point is the
      // middle of its run (pipeMidRun), not the end it happens to start at.
      return {
        id: component.id,
        label: component.label || 'Pipe',
        fluid: plainStart(component.id, pipe.fluid, plainLevel(pipe.fluid), volume, ncg)
          ?? createFluidState(temp, pressure, phase, quality, volume, ncg),
        volume,
        hydraulicDiameter: pipe.diameter,
        flowArea: Math.PI * radius * radius,
        passageLength: pipe.length,
        height: 0,  // Pipes are well-mixed, height doesn't affect separation
        elevation: pipeMidRun(pipe),
        ...traced(component),
      };
    }

    case 'pump': {
      const pump = component as any;
      // Pump node volume = pump casing PLUS its associated piping run.
      // Flow connections in this model carry no volume of their own, so the
      // liquid sitting in the suction/discharge piping (several m³ for a large
      // pump: e.g. 10 m of 0.4 m pipe is 1.3 m³) must be lumped into the pump
      // node. Modeling only the bare casing (~0.1 m³) gives the node an
      // unrealistically high acoustic impedance Z = sqrt(K*L/(V*A)) - any kg/s
      // flow slam then produces tens of bar of water hammer that real piping
      // inventory would absorb.
      // Scale: volume ≈ 0.004 * ratedFlow (500 kg/s → 2 m³, 5000 kg/s → 20 m³,
      // consistent with casing + connected pipe inventory; a large pump's
      // casing alone is several m³ and its station piping several more).
      // Minimum 0.3 m³. Raised from 0.002/0.1 after pump bodies remained the
      // dominant water-hammer resonators (and dt-rejection source) even with
      // the connection pipe-inventory lumping pass - see that pass in
      // createSimulationFromPlant.
      const ratedFlow = pump.ratedFlow || 100;

      // Gas circulators: honor a vapor-phase spec and an NCG fill (partial
      // pressures in bar), like tanks/pipes. A pump built DRY (delivered
      // from the yard, never primed) holds ambient air - the same air the
      // environment node is made of - instead of the liquid it is meant to
      // pump: its own head on that air is a few hundred pascals, so it
      // fills only if the suction floods it.
      const dry = pump.initialFill === 'dry';
      const air = dry ? ambientAir(buildAmbient) : null;
      const pumpPhase = dry || pump.fluid?.phase === 'vapor' ? 'vapor' : 'liquid';
      const temp = air ? air.temperature : (pump.fluid?.temperature || 350);
      const pressure = air ? air.steamPressure : startingPressure(pump.fluid, 1e6);
      const initialNcg = air ? air.ncg : pump.initialNcg;

      // The 0.002 * ratedFlow scale is a RESIDENCE-TIME inventory (casing +
      // piping run) sized for water. A gas circulator moving the same kg/s
      // moves ~150x the volume, and its ducting is correspondingly large -
      // scale by the design gas density or the node's tiny gas mass caps the
      // whole loop's timestep.
      // An explicit `volume` wins, as it does for tanks and valves: the
      // derivation below is a rating-based guess at "casing plus some pipe",
      // and a plant that knows its actual suction and discharge runs should
      // be able to say so. It matters most when a line VOIDS - a pump node
      // that drains to a couple of hundred grams of flashed steam turns over
      // its whole inventory every step and takes the timestep with it.
      let volume = pump.volume !== undefined
        ? pump.volume
        : Math.max(0.3, 0.004 * ratedFlow);
      // A dry pump is still a water pump: its casing is sized for the water
      // it will hold, not for the air it happens to start with
      if (pump.volume === undefined && pumpPhase === 'vapor' && !dry) {
        let rhoGas = Math.max(0.1, (pressure * 0.018) / (8.314 * temp)); // steam
        if (initialNcg) {
          for (const [species, bar] of Object.entries(initialNcg as Record<string, number>)) {
            const M = GAS_PROPERTIES[species as GasSpecies]?.molecularWeight ?? 0.028;
            rhoGas += ((bar as number) * 1e5 * M) / (8.314 * temp);
          }
        }
        volume = Math.max(0.5, (0.002 * ratedFlow * 1000) / rhoGas);
      }
      return {
        id: component.id,
        label: component.label || 'Pump',
        fluid: plainStart(component.id, pump.fluid, pumpPhase === 'vapor' ? 0 : plainLevel(pump.fluid), volume, dry ? undefined : initialNcg) ?? createFluidState(
          temp, pressure, pumpPhase, pumpPhase === 'vapor' ? 1 : 0, volume, initialNcg
        ),
        volume,
        hydraulicDiameter: pump.diameter || 0.3,
        flowArea: Math.PI * Math.pow((pump.diameter || 0.3) / 2, 2),
        height: pumpCasingHeight(pump),
        elevation,
        ...traced(component),
      };
    }

    case 'valve': {
      const valve = component as any;
      // Valve volume scales with diameter
      // Approximate as a cylinder: V ≈ π * (D/2)² * 2D (body length ≈ 2x diameter)
      // For 0.2m valve: V ≈ 0.013 m³
      // Minimum 0.01 m³ to avoid numerical issues
      const diameter = valve.diameter || 0.2;
      // Explicit volume lets a preset lump the connected piping inventory into
      // the valve node (tiny nodes on violent lines, e.g. relief discharge,
      // otherwise drain to the mass floor and collapse the timestep).
      const volume = valve.volume !== undefined
        ? valve.volume
        : Math.max(0.01, Math.PI * Math.pow(diameter / 2, 2) * diameter * 2);
      const temp = valve.fluid?.temperature || 350;
      const pressure = startingPressure(valve.fluid, 1e6);

      const valvePhase = valve.fluid?.phase === 'vapor' ? 'vapor' : 'liquid';
      return {
        id: component.id,
        label: component.label || 'Valve',
        fluid: plainStart(component.id, valve.fluid, plainLevel(valve.fluid), volume, valve.initialNcg) ?? createFluidState(
          temp, pressure, valvePhase, valvePhase === 'vapor' ? 1 : 0, volume, valve.initialNcg
        ),
        volume,
        hydraulicDiameter: valve.diameter || 0.2,
        flowArea: Math.PI * Math.pow((valve.diameter || 0.2) / 2, 2),
        height: 0,  // Valves are well-mixed
        elevation,
        ...traced(component),
      };
    }

    case 'vessel': {
      const vessel = component as any;
      const radius = vessel.innerDiameter / 2;
      const inside = Math.PI * radius * radius * vessel.height;
      const volume = vessel.fuelRodCount > 0 ? coolantRoom(component, inside, radius) : inside;
      const temp = vessel.fluid?.temperature || 580; // Higher default for reactor vessel
      const pressure = startingPressure(vessel.fluid, 15e6); // 150 bar typical PWR

      // Use fillLevel to determine the liquid/vapor split
      // fillLevel is 0-1, default to 1.0 (full) if not specified
      const fillLevel = vessel.fillLevel !== undefined ? vessel.fillLevel : 1.0;

      let fluid: FluidState;

      if (fillLevel >= 0.999) {
        // Fully liquid - use specified pressure
        fluid = createFluidState(temp, pressure, 'liquid', 0, volume);
      } else if (fillLevel <= 0.001) {
        // Fully vapor
        const satPressure = Water.saturationPressure(temp);
        fluid = createFluidState(temp, satPressure, 'vapor', 1, volume);
      } else {
        // Partially filled - two-phase mixture at saturation
        const satPressure = Water.saturationPressure(temp);

        // Calculate quality from fill level (volume fraction to mass fraction)
        const rho_f = Water.saturatedLiquidDensity(temp);
        const rho_g = Water.saturatedVaporDensity(temp);
        const m_liquid = rho_f * fillLevel * volume;
        const m_vapor = rho_g * (1 - fillLevel) * volume;
        const totalMass = m_liquid + m_vapor;
        const quality = m_vapor / totalMass;

        fluid = createFluidState(temp, satPressure, 'two-phase', quality, volume);
      }

      return {
        id: component.id,
        label: component.label || 'Vessel',
        fluid,
        volume,
        hydraulicDiameter: 0.012, // Typical fuel channel
        flowArea: Math.PI * radius * radius * 0.5, // Account for internals
        height: vessel.height,
        elevation,
      };
    }

    case 'heatExchanger':
      // Heat exchangers create a shell-side node plus one node PER TUBE BUNDLE.
      // The first bundle comes back here (it is the node the component's
      // simNodeId points at); the rest are built alongside the shell node.
      return createHeatExchangerTubeNode(component, 0);

    case 'turbine-generator': {
      const turbineGen = component as any;
      // Approximate the steam path as a cylinder (length = width, diameter =
      // height), scaled down for internal blading/casing.
      const pathArea = Math.PI * Math.pow((turbineGen.height || 4) / 2, 2) * 0.6;
      const pathVolume = Math.max(2, pathArea * (turbineGen.width || 10));
      // The node models the machine as ONE volume at its EXHAUST state (the
      // expansion operator advects header enthalpy in and takes all the stage
      // work back out, so that is where the (m, U, V) state lands). But a real
      // machine's steam spans ~2 decades of density from throttle to exhaust,
      // and most of its MASS sits at the dense end: along an expansion the
      // mass-weighted mean density is the log mean, rho_in/ln(rho_in/rho_out).
      // For a condensing machine (say 40 bar, 13 kg/m3, down to 0.1 bar,
      // 0.06 kg/m3) that mean is ~30x the exhaust density - so a node priced
      // at exhaust density under-holds the machine's inventory by that
      // factor. Cross-check on the Xe-100: geometric path volume 42 m3 held
      // 2.6 kg where the log-mean estimate gives ~100 kg.
      //
      // Scale the node volume so it HOLDS the physical inventory at exhaust
      // density. Volume and initial mass scale together at the same intensive
      // state, so pressures and flows are untouched - only the storage term
      // grows, which is the point: the node's energy turnover time was
      // ~0.1 s and was the single largest consumer of the RK45 error budget
      // (60% on the Xe-100), throttling the whole plant's timestep.
      //
      // The factor is fixed at its design-vacuum value, so a machine running
      // at high backpressure overstates its inventory (the true ratio shrinks
      // as exhaust density rises). That errs toward slower, smoother
      // transients. The honest alternative - a node at the mid-expansion
      // state between two Stodola resistances, whose density gives the right
      // inventory with the bare geometric volume - is a redesign of the
      // turbine's connection physics (discussed with Erick 2026-08-31;
      // option B, parked unless this approximation's artifacts matter).
      //
      // A gas turbine expands two- or threefold, not five-hundredfold: the
      // log mean is within half again of the exhaust density, and its casing
      // is taken as it is.
      const STEAM_PATH_INVENTORY_FACTOR = 30;
      const isGasTurbine = turbineGen.turbineType === 'gas';
      const volume = pathVolume * (isGasTurbine ? 1 : STEAM_PATH_INVENTORY_FACTOR);
      const temp = turbineGen.inletFluid?.temperature || saturationTemperature(5.5e6);
      const pressure = turbineGen.inletFluid?.pressure || 5.5e6;
      // Governor valve position: 0 = closed, 1 = open
      const governorValve = turbineGen.governorValve ?? 1.0;

      // Design point for the swallowing bound (Stodola cone law) is its own
      // sticky property, frozen at the FIRST simulation build from the
      // initial inlet pressure. Mode-switch resumes write LIVE conditions
      // into inletFluid, so deriving the design point from it fresh each
      // build would let a trip or transient silently re-rate the machine.
      // Stamped on the component so saves keep it; editable in the dialog
      // (0/absent = re-freeze at the next simulation start).
      if (!(turbineGen.designInletPressure > 0)) {
        turbineGen.designInletPressure = pressure;
      }

      // Honor a declared phase/quality: the write-back stores the live
      // state, so an EDITED turbine resumes holding the wet or superheated
      // steam it actually contained instead of casing-full design steam
      const declaredPhase = turbineGen.inletFluid?.phase;
      const tgPhase = declaredPhase === 'two-phase' ? 'two-phase'
        : declaredPhase === 'liquid' ? 'liquid' : 'vapor';
      const tgQuality = tgPhase === 'two-phase' ? (turbineGen.inletFluid?.quality ?? 1)
        : tgPhase === 'vapor' ? 1 : 0;

      return {
        id: component.id,
        label: component.label || 'Turbine-Generator',
        fluid: createFluidState(temp, pressure, tgPhase, tgQuality, volume,
          isGasTurbine ? turbineGen.initialNcg : undefined),
        volume,
        // The steam path's section at the exhaust, where this node's state
        // is: what a burst casing can open to, whatever the machine's size
        flowArea: pathArea,
        hydraulicDiameter: Math.sqrt(4 * pathArea / Math.PI),
        height: 0,  // Turbines are well-mixed
        elevation,
        governorValve,
        steamTurbine: true,
        // Swallowing capacity: what the first-stage nozzles pass at design
        // inlet conditions. The expansion operator needs it because a turbine
        // is a fixed set of choked nozzles - handing it whatever flow a
        // connection transient offers turned momentary spikes into
        // multi-gigawatt power readings.
        // (A gas turbine's blading is in the momentum equation instead -
        // stampGasTurbineCones - so it is never offered more than it takes.)
        ratedSteamFlow: isGasTurbine ? undefined : turbineGen.ratedSteamFlow,
        designInletPressure: turbineGen.designInletPressure,
        // Design-point PEAK isentropic efficiency of the blading. The
        // dialog has edited `efficiency`/`turbineEfficiency` on the
        // component since the construction UI existed, but the expansion
        // ignored it and used one global constant for every machine; this
        // is what wires it up. Absent = the module's default.
        isentropicEfficiency: turbineGen.efficiency ?? turbineGen.turbineEfficiency
          ?? TURBINE_ISENTROPIC_EFFICIENCY,
      };
    }

    case 'turbine-driven-pump': {
      const tdPump = component as any;
      const volume = 2;
      const temp = tdPump.inletFluid?.temperature || saturationTemperature(5.5e6);
      const pressure = tdPump.inletFluid?.pressure || 5.5e6;
      // Frozen at the first start, as a turbine-generator's is, so an edit
      // rates the drive at its design steam and not at whatever is in it
      if (!(tdPump.designInletPressure > 0)) tdPump.designInletPressure = pressure;
      // Same phase/quality honor as the turbine-generator: inletFluid is
      // live state after a mode-switch write-back (the drive's sizing lives
      // in ratedSteamFlow, not here)
      const tdPhase = tdPump.inletFluid?.phase === 'two-phase' ? 'two-phase'
        : tdPump.inletFluid?.phase === 'liquid' ? 'liquid' : 'vapor';
      const tdQuality = tdPhase === 'two-phase' ? (tdPump.inletFluid?.quality ?? 1)
        : tdPhase === 'vapor' ? 1 : 0;

      return {
        id: component.id,
        label: component.label || 'TD Pump',
        fluid: createFluidState(temp, pressure, tdPhase, tdQuality, volume),
        volume,
        hydraulicDiameter: 0.2,
        flowArea: 0.05,
        height: 0,  // TD pumps are well-mixed
        elevation,
      };
    }

    case 'condenser': {
      const condenser = component as any;
      const volume = condenser.width * condenser.width * condenser.height || 50;
      const pressure = startingPressure(condenser.fluid, 5000); // 0.05 bar = 5 kPa default
      // A gas cooler is built around the temperature it is to cool its gas to,
      // as a condenser is around its saturation temperature. The gas in it is
      // one stirred volume, so all of it meets the water at that temperature.
      const cooler = condenser.coolsGas === true;
      if (cooler && !(condenser.gasOutletTemperature > 0)) {
        throw new Error(`[Factory] Gas cooler '${component.id}' does not say what temperature it cools its gas to.`);
      }
      const temp = cooler ? condenser.gasOutletTemperature : saturationTemperature(pressure);

      // Get cooling water properties from component
      const heatSinkTemp = condenser.coolingWaterTemp || 293; // K
      const coolingWaterFlow = condenser.coolingWaterFlow || 50000; // kg/s
      const coolingCapacity = condenser.coolingCapacity || 2000e6; // W (default 2000 MW)

      // Calculate UA from design conditions using LMTD
      // At design: Q = UA × LMTD
      // Steam condenses at T_sat (design), cooling water rises from T_cw_in to T_cw_out
      // The design pressure is the component's own, not the shell's pressure:
      // that is live state on a rebuild, and rating the tubes from it changed
      // the surface of a condenser edited while it was off its design point
      // (a third of it, from 0.05 to 0.10 bar). A design that does not state
      // one is frozen at what it first starts at, as a turbine's is.
      if (!cooler && !(condenser.operatingPressure > 0)) condenser.operatingPressure = pressure;
      const T_sat_design = cooler ? temp : saturationTemperature(condenser.operatingPressure);
      const c_p_water = 4186; // J/kg-K for cooling water
      const T_cw_in = heatSinkTemp;
      const T_cw_out = T_cw_in + coolingCapacity / (coolingWaterFlow * c_p_water);

      // LMTD for counter-flow condenser (steam at T_sat, water from T_in to T_out)
      const dT1 = T_sat_design - T_cw_in;  // Hot end: steam vs cold water in
      const dT2 = T_sat_design - T_cw_out; // Cold end: steam vs warm water out

      let LMTD_design: number;
      if (Math.abs(dT1 - dT2) < 0.1) {
        // Avoid division by zero when dT1 ≈ dT2
        LMTD_design = dT1;
      } else if (dT1 <= 0 || dT2 <= 0) {
        if (cooler) {
          throw new Error(`[Factory] Gas cooler '${component.id}' cannot take ${(coolingCapacity / 1e6).toFixed(0)} MW out at ` +
            `${(temp - 273.15).toFixed(0)} C with ${coolingWaterFlow} kg/s of water, which would leave at ` +
            `${(T_cw_out - 273.15).toFixed(0)} C. More or colder water, or warmer gas.`);
        }
        // Invalid design conditions - use simple approximation
        console.warn(`[Factory] Condenser ${component.id}: Invalid design temps, using fallback UA`);
        LMTD_design = Math.max(dT1, 1); // At least 1K difference
      } else {
        LMTD_design = (dT1 - dT2) / Math.log(dT1 / dT2);
      }

      const condenserUA = coolingCapacity / LMTD_design;
      console.log(`[Factory] Condenser ${component.id}: UA=${(condenserUA/1e6).toFixed(1)} MW/K, ` +
        `LMTD_design=${LMTD_design.toFixed(1)}K, T_sat=${(T_sat_design-273.15).toFixed(1)}°C, ` +
        `T_cw_in=${(T_cw_in-273.15).toFixed(1)}°C, T_cw_out=${(T_cw_out-273.15).toFixed(1)}°C`);

      // Condenser height - use actual component height so separation can occur
      // (liquid collects in hotwell at bottom, vapor in upper shell)
      const condenserHeight = condenser.height || 3;  // m

      // Get NCG initial conditions if specified (partial pressures in bar)
      // Condensers often have air ingress that needs to be evacuated
      const ncg: NcgPartialPressures | undefined = condenser.initialNcg;

      // Compute initial quality from fillLevel (volume fraction of hotwell liquid),
      // same approach as tank/vessel components. A hardcoded mass-fraction quality
      // is not physically meaningful here: at condenser pressure, vapor is ~4-5 orders
      // of magnitude less dense than liquid, so a small mass fraction of liquid still
      // corresponds to nearly the entire volume - and vice versa, a small mass fraction
      // of vapor (e.g. quality=0.1) corresponds to a nearly-empty hotwell.
      const fillLevel = condenser.fillLevel !== undefined ? condenser.fillLevel : 0.05;
      const rho_f = Water.saturatedLiquidDensity(temp);
      const rho_g = Water.saturatedVaporDensity(temp);
      const m_liquid = rho_f * fillLevel * volume;
      const m_vapor = rho_g * (1 - fillLevel) * volume;
      const quality = m_vapor / (m_liquid + m_vapor);

      return {
        id: component.id,
        label: component.label || 'Condenser',
        fluid: cooler
          ? createFluidState(condenser.fluid?.temperature ?? temp, pressure, condenser.fluid?.phase ?? 'vapor',
            condenser.fluid?.quality ?? 1, volume, ncg)
          : createFluidState(temp, pressure, 'two-phase', quality, volume, ncg),
        volume,
        hydraulicDiameter: 0.02,
        flowArea: 2,
        height: condenserHeight,  // Allow phase separation
        elevation,
        heatSinkTemp,
        coolingWaterFlow,
        coolingWaterPumpId: component.id,
        condenserUA,
        ...(cooler ? { coolsGas: true } : {}),
      };
    }

    case 'reactorVessel': {
      // Reactor vessel IS the downcomer region - creates its own flow node
      const rv = component as ReactorVesselComponent;

      // The vessel's stored volume if it has one (a design that fills part of
      // the space with something else states it), otherwise everything inside
      // the vessel that is not inside the barrel: the ring, the lower plenum
      // and the space over the core. (This used to be the ring alone, on a
      // node still as tall as the whole vessel - a fifth of a BWR's water.)
      const vesselInnerRadius = rv.innerDiameter / 2;
      const { outside, barrelOuterRadius } =
        reactorVolumes(rv, coreBarrel ? coreBarrel.height : barrelHeightFromGaps(rv));
      const downcomerVolume: number = (rv as any).volume !== undefined ? (rv as any).volume : outside;

      // Use fillLevel to determine the liquid/vapor split
      const fillLevel = rv.fillLevel !== undefined ? rv.fillLevel : 1.0;

      // Get NCG initial conditions if specified (partial pressures in bar)
      const ncg: NcgPartialPressures | undefined = (rv as any).initialNcg;

      let fluid: FluidState;
      const pressure = startingPressure(rv.fluid, 155e5); // Default PWR pressure
      const plain = plainStart(component.id, rv.fluid, fillLevel, downcomerVolume, ncg);

      if (plain) {
        fluid = plain;
      } else if (fillLevel >= 0.999) {
        const temp = rv.fluid?.temperature || 565; // ~292°C
        console.log(`[Factory] ReactorVessel ${component.id} (downcomer): creating LIQUID state at ${pressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'liquid', 0, downcomerVolume, ncg);
      } else if (fillLevel <= 0.001) {
        const temp = rv.fluid?.temperature || 620;
        console.log(`[Factory] ReactorVessel ${component.id} (downcomer): creating VAPOR state at ${pressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'vapor', 1, downcomerVolume, ncg);
      } else {
        const temp = Water.saturationTemperature(pressure);
        const rho_f = Water.saturatedLiquidDensity(temp);
        const rho_g = Water.saturatedVaporDensity(temp);
        const m_liquid = rho_f * fillLevel * downcomerVolume;
        const m_vapor = rho_g * (1 - fillLevel) * downcomerVolume;
        const totalMass = m_liquid + m_vapor;
        const quality = m_vapor / totalMass;
        console.log(`[Factory] ReactorVessel ${component.id} (downcomer): creating TWO-PHASE state: fillLevel=${fillLevel}, P=${(pressure/1e5).toFixed(1)} bar, quality=${quality.toFixed(4)}`);
        fluid = createFluidState(temp, pressure, 'two-phase', quality, downcomerVolume, ncg);
      }

      return {
        id: component.id,
        label: component.label || 'Reactor Vessel (Downcomer)',
        fluid,
        volume: downcomerVolume,
        hydraulicDiameter: 2 * (vesselInnerRadius - barrelOuterRadius), // Annular gap
        flowArea: Math.PI * (vesselInnerRadius * vesselInnerRadius - barrelOuterRadius * barrelOuterRadius),
        height: rv.height,
        elevation,
      };
    }

    case 'coreBarrel': {
      // Core barrel is the core region inside a reactor vessel
      const barrel = component as CoreBarrelComponent;

      // Use stored volume from construction manager (accounts for barrel geometry)
      // Fallback to simplified calculation if not available
      const coreRadius = barrel.innerDiameter / 2;
      const calculatedVolume = Math.PI * coreRadius * coreRadius * barrel.height;
      let coreVolume = (barrel as any).volume !== undefined ? (barrel as any).volume : calculatedVolume;

      // A pebble bed displaces most of the barrel: coolant only fills the
      // packing voids, and the open flow area shrinks to match.
      let flowArea = Math.PI * coreRadius * coreRadius;
      if ((barrel as any).fuelRodCount > 0) coreVolume = coolantRoom(component, coreVolume, coreRadius);
      if ((barrel as any).fuelForm === 'pebbles') {
        const pg = corePebbleGeometry(component);
        const pebbleVolume = pg.pebbleCount * (Math.PI / 6) * Math.pow(pg.pebbleDiameter, 3);

        const bedRadius = coreCylinder(component).diameter / 2;
        const bedVolume = Math.PI * bedRadius * bedRadius * pg.activeHeight;
        flowArea = Math.PI * bedRadius * bedRadius * PEBBLE_BED_VOID_FRACTION;
        console.log(
          `[Factory] CoreBarrel ${component.id}: pebble bed packs ${(pebbleVolume / bedVolume * 100).toFixed(1)}% ` +
          `(${pg.pebbleCount} x ${(pg.pebbleDiameter * 1000).toFixed(0)} mm in ${bedVolume.toFixed(2)} m3), ` +
          `against the ${((1 - PEBBLE_BED_VOID_FRACTION) * 100).toFixed(0)}% the flow area and bed ` +
          `conduction assume; ${coreVolume.toFixed(2)} m3 left for coolant`);
      }

      // Use fluid from component or default to typical PWR conditions
      const pressure = startingPressure(barrel.fluid, 155e5);

      let fluid: FluidState;

      let initQuality = barrel.fluid?.quality ?? 0;
      const level = barrel.fillLevel;
      // (Its level from the design, or after a run what its quality leaves)
      const plain = plainStart(component.id, barrel.fluid,
        (barrel.fluid?.phase === 'two-phase' && !(initQuality > 0) ? level : undefined) ?? plainLevel(barrel.fluid),
        coreVolume, (barrel as any).initialNcg);
      if (barrel.fluid?.phase === 'two-phase' && !(initQuality > 0) && level !== undefined) {
        // The design states how full the core region is, not a quality
        const Tsat = Water.saturationTemperature(pressure);
        const vapor = Water.saturatedVaporDensity(Tsat) * (1 - level);
        initQuality = vapor / (vapor + Water.saturatedLiquidDensity(Tsat) * level);
      }
      if (plain) {
        fluid = plain;
      } else if (barrel.fluid?.phase === 'vapor') {
        // Gas-cooled core: steam at its (usually tiny) partial pressure plus
        // an NCG fill (initialNcg, partial pressures in bar)
        const temp = barrel.fluid?.temperature || 700;
        console.log(`[Factory] CoreBarrel ${component.id}: creating VAPOR state at ${pressure/1e5} bar (steam) + NCG, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'vapor', 1, coreVolume, (barrel as any).initialNcg);
      } else if (barrel.fluid?.phase === 'two-phase' && initQuality > 0) {
        // Boiling core (e.g. BWR): initialize at saturation with the specified
        // steam quality so the equilibrium void content is present from t=0.
        // Critical initialization anchors density feedback to this state, so
        // starting a boiling core liquid-full would insert several dollars of
        // negative reactivity as soon as operating voids develop.
        const quality = initQuality;
        const temp = Water.saturationTemperature(pressure);
        console.log(`[Factory] CoreBarrel ${component.id}: creating TWO-PHASE state: P=${(pressure/1e5).toFixed(1)} bar, quality=${quality.toFixed(4)}`);
        fluid = createFluidState(temp, pressure, 'two-phase', quality, coreVolume, (barrel as any).initialNcg);
      } else {
        const temp = barrel.fluid?.temperature || 580; // Slightly hotter than inlet
        console.log(`[Factory] CoreBarrel ${component.id}: creating LIQUID state at ${pressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, pressure, 'liquid', 0, coreVolume, (barrel as any).initialNcg);
      }

      return {
        id: component.id,
        label: component.label || 'Core Region',
        fluid,
        volume: coreVolume,
        hydraulicDiameter: barrel.innerDiameter,
        flowArea,
        height: barrel.height,
        elevation,
      };
    }

    case 'crossVessel': {
      // Cross-vessel - like a horizontal straight-tube HX with one tube
      // Two flow nodes: inner pipe (hot leg) and annulus (cold)
      // Return inner pipe node here; annulus is created separately like HX shell
      const cv = component as any;

      // Inner pipe volume and properties: the gas runs in the bore the
      // hot-duct insulation (if any) leaves, not the pipe's own bore
      const innerRadius = crossVesselInsulation(cv).gasBore / 2;
      const innerVolume = (cv as any).innerVolume || Math.PI * innerRadius * innerRadius * cv.length;

      // Use fluid from component or default to typical hot leg conditions
      const pressure = startingPressure(cv.fluid, 155e5);
      const temp = cv.fluid?.temperature || 593; // ~320°C typical hot leg

      // Gas-cooled plants run a coaxial hot duct - hot gas down the middle,
      // cold return in the annulus, pressure boundary at the COLD temperature.
      // Honour a vapor-phase spec and an NCG fill the same way the HX tube
      // side does (`initialNcg`, partial pressures in bar).
      const innerPhase = cv.fluid?.phase === 'vapor' ? 'vapor' : 'liquid';
      const innerNcg: NcgPartialPressures | undefined = cv.initialNcg;
      let fluid: FluidState;
      console.log(`[Factory] CrossVessel ${component.id}: creating inner pipe ` +
        `${innerPhase.toUpperCase()} state at ${pressure / 1e5} bar, ${temp}K` +
        (innerNcg ? ` + NCG` : ''));
      fluid = createFluidState(temp, pressure, innerPhase, innerPhase === 'vapor' ? 1 : 0,
        innerVolume, innerNcg);

      // Return inner pipe node; annulus is created separately
      return {
        id: `${component.id}-inner`,
        label: `${component.label || 'Cross-Vessel'} Inner`,
        fluid,
        volume: innerVolume,
        passageLength: innerVolume / (Math.PI * innerRadius * innerRadius),
        hydraulicDiameter: 2 * innerRadius,
        flowArea: Math.PI * innerRadius * innerRadius,
        height: 0,  // Horizontal, well-mixed
        elevation,
      };
    }

    case 'building': {
      // Building/Containment - large structure, defaults to air at atmospheric pressure
      const building = component as any;

      // Calculate volume based on shape
      let volume: number;
      let footprintArea: number;
      let hydraulicDiameter: number;

      // The slice of the building this node is: the whole of it when there
      // are no floors, otherwise one room between two slabs. The plan is the
      // same either way - floors divide a building horizontally - so only the
      // height and where it starts change.
      const roomHeight = room ? room.height : building.height;
      const roomBase = room ? room.bottom : elevation;

      if (building.shape === 'cylinder') {
        const radius = (building.diameter || 40) / 2;
        volume = Math.PI * radius * radius * roomHeight;
        footprintArea = Math.PI * radius * radius;
        hydraulicDiameter = building.diameter || 40;
      } else {
        // Rectangle
        const width = building.width || 40;
        const length = building.length || 40;
        volume = width * length * roomHeight;
        footprintArea = width * length;
        hydraulicDiameter = Math.sqrt(width * length);  // Equivalent diameter
      }
      volume -= contents.reduce((v, o) => v + o.crossSectionalArea * (o.topElevation - o.bottomElevation), 0);
      if (!(volume > 0)) {
        throw new Error(`[Factory] '${component.id}': the ice condenser in it takes up more room than it has.`);
      }

      // Default to atmospheric pressure (1.01325 bar) and room temperature
      const fillLevel = building.fillLevel !== undefined ? building.fillLevel : 0;
      const temp = building.fluid?.temperature || 293;  // ~20°C

      // Default NCG is atmospheric air if not specified
      const ncg: NcgPartialPressures = building.initialNcg || {
        N2: 0.78,   // bar - nitrogen
        O2: 0.21,   // bar - oxygen
        Ar: 0.009,  // bar - argon
      };

      // Calculate total NCG pressure from partial pressures
      let ncgTotalPressure = 0;
      for (const species of ['N2', 'O2', 'Ar', 'H2', 'He', 'CO2', 'CO'] as const) {
        if (ncg[species]) {
          ncgTotalPressure += ncg[species] * 1e5; // bar to Pa
        }
      }

      // For buildings, the user-specified pressure is TOTAL pressure (steam + NCG)
      // We need to calculate steam pressure = total - NCG
      // Default total pressure is ~1 bar (atmospheric)
      const totalPressure = building.fluid?.pressure ?? 101325;
      // Steam pressure is total minus NCG, but must be at least MIN_STEAM_PRESSURE_PA
      const steamPressure = Math.max(totalPressure - ncgTotalPressure, MIN_STEAM_PRESSURE_PA);

      let fluid: FluidState;

      if (fillLevel >= 0.999) {
        // Fully liquid (unusual for a building but possible, e.g., flooded)
        console.log(`[Factory] Building ${component.id}: creating LIQUID state, P_total=${totalPressure/1e5} bar, P_steam=${steamPressure/1e5} bar, ${temp}K`);
        fluid = createFluidState(temp, steamPressure, 'liquid', 0, volume, ncg);
      } else if (fillLevel <= 0.001) {
        // Fully vapor/gas (normal case for containment)
        console.log(`[Factory] Building ${component.id}: creating VAPOR state, P_total=${totalPressure/1e5} bar, P_steam=${steamPressure/1e5} bar, ${temp}K with air`);
        fluid = createFluidState(temp, steamPressure, 'vapor', 1, volume, ncg);
      } else {
        // Partially filled - two-phase mixture
        const T_sat = Water.saturationTemperature(steamPressure);
        const rho_f = Water.saturatedLiquidDensity(T_sat);
        const rho_g = Water.saturatedVaporDensity(T_sat);
        const m_liquid = rho_f * fillLevel * volume;
        const m_vapor = rho_g * (1 - fillLevel) * volume;
        const totalMass = m_liquid + m_vapor;
        const quality = m_vapor / totalMass;

        console.log(`[Factory] Building ${component.id}: creating TWO-PHASE state: fillLevel=${fillLevel}, P_steam=${(steamPressure/1e5).toFixed(2)} bar, quality=${quality.toFixed(4)}`);
        fluid = createFluidState(T_sat, steamPressure, 'two-phase', quality, volume, ncg);
      }

      return {
        id: `${component.id}${room?.suffix ?? ''}`,
        label: room && room.suffix
          ? `${component.label || 'Building'} room ${room.index}`
          : (component.label || 'Building'),
        fluid,
        volume,
        hydraulicDiameter,
        flowArea: footprintArea,
        height: roomHeight,
        elevation: roomBase,
        ...(contents.length > 0 ? { internalObstructions: contents } : {}),
      };
    }

    case 'pool': {
      const pool = component as any;
      const side = pool.side ?? 12;
      const depth = pool.depth ?? 12;
      const geo = poolRackGeometry(component);
      // Water capacity: the basin less what the fuel rods displace. The node
      // is one well-mixed prism, as every other node is, so the displacement
      // is carried in its cross-section rather than as a band - the level is
      // then exact on inventory, and reads a few centimetres low across the
      // rack band itself.
      const volume = side * side * depth - geo.rodCrossSection * geo.activeHeight;
      if (volume <= 0) {
        throw new Error(
          `[Factory] Pool '${component.id}': the racks displace more than the basin holds ` +
          `(${(geo.rodCrossSection * geo.activeHeight).toFixed(1)} m3 of rods in a ` +
          `${side.toFixed(1)} x ${side.toFixed(1)} x ${depth.toFixed(1)} m pool).`
        );
      }
      const fillLevel = pool.fillLevel !== undefined ? pool.fillLevel : 1.0;
      const ncg: NcgPartialPressures | undefined = pool.initialNcg;
      // Same IC convention as a tank: `fluid.pressure` is the STEAM partial
      // pressure and the NCG spec is added on top, so an open pool is water
      // at its own vapour pressure under a column of air.
      const pressure = Math.max(pool.fluid?.pressure ?? Water.saturationPressure(293.15), MIN_STEAM_PRESSURE_PA);

      let fluid: FluidState;
      if (fillLevel >= 0.999) {
        const temp = pool.fluid?.temperature || 303.15;
        console.log(`[Factory] Pool ${component.id}: creating LIQUID state at ${(pressure / 1e5).toFixed(4)} bar steam, ${temp.toFixed(1)}K`);
        fluid = createFluidState(temp, pressure, 'liquid', 0, volume, ncg);
      } else if (fillLevel <= 0.001) {
        const temp = pool.fluid?.temperature || 303.15;
        console.log(`[Factory] Pool ${component.id}: creating VAPOR state (dry pool) at ${(pressure / 1e5).toFixed(4)} bar steam, ${temp.toFixed(1)}K`);
        fluid = createFluidState(temp, pressure, 'vapor', 1, volume, ncg);
      } else {
        const temp = Water.saturationTemperature(pressure);
        const rho_f = Water.saturatedLiquidDensity(temp);
        const rho_g = Water.saturatedVaporDensity(temp);
        const m_liquid = rho_f * fillLevel * volume;
        const m_vapor = rho_g * (1 - fillLevel) * volume;
        const quality = m_vapor / (m_liquid + m_vapor);
        console.log(`[Factory] Pool ${component.id}: creating TWO-PHASE state: fillLevel=${fillLevel}, P_steam=${(pressure / 1e5).toFixed(4)} bar, T_sat=${temp.toFixed(1)}K, quality=${quality.toExponential(3)}`);
        fluid = createFluidState(temp, pressure, 'two-phase', quality, volume, ncg);
      }

      return {
        id: component.id,
        label: component.label || 'Spent Fuel Pool',
        fluid,
        volume,
        hydraulicDiameter: Math.min(side, depth),
        flowArea: side * side,
        height: depth,
        elevation,
      };
    }

    case 'iceCondenser': {
      const sizes = iceCondenserSizes(component), volume = sizes.freeVolume;
      const { fluid: ic, fillLevel } = component;
      if (!ic) throw new Error(`[Factory] Ice condenser '${component.id}' does not say what the gas in it is.`);
      // (fluid.pressure is the steam's, the gas on top of it, as in a pool.
      // Not held up to MIN_STEAM_PRESSURE_PA: over ice there is less than that.)
      let fluid: FluidState;
      if (fillLevel <= 1e-6) {
        fluid = createFluidState(ic.temperature, ic.pressure, 'vapor', 1, volume, component.initialNcg);
      } else {
        const T = Water.saturationTemperature(ic.pressure);
        const liquid = Water.saturatedLiquidDensity(T) * fillLevel, vapor = Water.saturatedVaporDensity(T) * (1 - fillLevel);
        fluid = createFluidState(T, ic.pressure, 'two-phase', vapor / (liquid + vapor), volume, component.initialNcg);
      }
      return {
        id: component.id,
        label: component.label || 'Ice Condenser',
        fluid,
        volume,
        hydraulicDiameter: sizes.hydraulicDiameter,
        flowArea: sizes.freeFlowArea,
        height: component.height,
        elevation,
      };
    }

    // Non-hydraulic by design: the supply yard holds parts, not fluid, and
    // the electrical network is wiring (see simulation/electrical.ts)
    case 'recombiner':   // (catalyst in its room's gas: createRecombiners)
    case 'warehouse':
    case 'bus':
    case 'transformer':
    case 'breaker':
    case 'diesel-generator':
    case 'battery':
      return null;

    default:
      console.warn(`[Simulation] Unknown component type: ${(component as any).type}`);
      return null;
  }
}

/**
 * The vertical extent of a pump's fluid pot: from its base up to its
 * DISCHARGE nozzle. A pump used to be a zero-height, well-mixed pot, which
 * priced every draw from it as the mixture - so a casing holding any air at
 * all could never get rid of it: the discharge line was priced at the
 * mixture's density, the air could not climb it, and a dry pump standing
 * in the sea sat air-bound for ever. A real casing vents through its
 * discharge, which is why the discharge is on TOP (end-suction /
 * top-discharge is the standard centrifugal layout, and a vertical wet-pit
 * pump's column head is the top of the machine): with the pot spanning
 * base-to-discharge, the discharge draws from the top of the casing - gas
 * first, while there is gas - and the suction from the bottom. The pot
 * fills, the air leaves up the line, and the pump primes.
 *
 * The nozzle heights are the same pinned port elevations every line to a
 * pump uses (height/2 - port.y on the drawn machine). A pump whose ports
 * put the discharge at or below its base keeps the old zero height.
 */
function pumpCasingHeight(pump: { diameter?: number; ports?: Array<{ position: { y: number } }> }): number {
  const ports = pump.ports ?? [];
  if (ports.length === 0) return 0;
  const half = pumpVisualHeight(pump) / 2;
  const top = Math.max(...ports.map(p => half - p.position.y));
  return top > 0 ? top : 0;
}

/**
 * Create pump state from a pump component
 */
function createPumpStateFromComponent(component: PlantComponent): PumpState | null {
  const pump = component as any;
  const isRunning = pump.running ?? true, electromagnetic = pump.pumpType === 'electromagnetic';
  const rating = {
    ratedHead: pump.ratedHead || 150,
    ratedFlow: pump.ratedFlow || 1000,
    // Read the same way by the motor sizing in electrical-rules.ts
    efficiency: pump.efficiency ?? (electromagnetic ? EM_EFFICIENCY : MOTOR_PUMP_EFFICIENCY),
  };

  return {
    id: component.id,
    running: isRunning,
    // Target speed (fraction of rated). Preserved even for pumps built
    // stopped: `running` is the switch, `speed` the setpoint - zeroing the
    // setpoint made a later `running = true` silently spin the pump at 0.
    speed: pump.speed ?? 1.0,
    // Pumps marked running start AT speed: the plant is loaded "already
    // operating", and a reactor at full power with stagnant coolant boils its
    // core during the ramp (density feedback then crushes the power).
    // Starting at speed used to be a water-hammer risk when momentum was
    // integrated explicitly, but the implicit pressure-flow solve brings the
    // loop to its friction-limited equilibrium smoothly. Pumps toggled on
    // mid-simulation still ramp via PumpSpeedRateOperator.
    effectiveSpeed: isRunning ? (pump.speed ?? 1.0) : 0,
    ...rating,
    motorElevation: 0,     // Set by the caller, which knows the ground
    connectedFlowPath: '', // Set later when connections are processed
    rampUpTime: electromagnetic ? EM_FIELD_TIME : 5.0,
    inertiaTime: electromagnetic ? EM_FIELD_TIME : pumpInertiaTime(rating, pump.ratedRpm ?? DEFAULT_PUMP_RPM, pump.flywheelInertia ?? 0),
    npshRequired: pump.npshRequired || 5,  // Default 5m NPSHr
    // The dialog's "Pump Type" is stored as pumpType (component-properties.ts,
    // construction-manager.ts); `pump.type` is the component KIND, 'pump'.
    // Reading that here built every pump as "pump", which matched neither
    // branch of pumpHeadFactor and silently took its positive-displacement
    // default.
    pumpType: pump.pumpType || 'centrifugal',
    ...(pump.pumpType === 'compressor' ? { ratedInletDensity: pump.ratedInletDensity } : {}),
    ...(pump.shaftTurbineId ? { shaftTurbineId: pump.shaftTurbineId } : {}),
  };
}

/**
 * What a compressor needs beyond a pump: the gas density its rated flow is
 * a volume flow at (frozen on the component at the first build, like a
 * turbine's design point), and the shaft it is on.
 */
function rateCompressor(
  component: PumpComponent, pump: PumpState, plantState: PlantState, state: SimulationState,
): void {
  if (component.shaftTurbineId) {
    if (component.pumpType !== 'compressor') {
      throw new Error(`[Factory] '${component.id}' is on a turbine's shaft, but only a compressor can be.`);
    }
    if (plantState.components.get(component.shaftTurbineId)?.type !== 'turbine-generator') {
      throw new Error(`[Factory] Compressor '${component.id}' is on the shaft of '${component.shaftTurbineId}', ` +
        `which is not a turbine-generator in this plant.`);
    }
    // It turns with the shaft: there is no switch on it
    pump.running = true;
    pump.effectiveSpeed = plantState.electrical?.enabled
      ? (plantState.components.get(component.shaftTurbineId) as TurbineGeneratorComponent).rotorSpeed ?? 1 : 1;
  }
  if (component.pumpType !== 'compressor') return;
  const node = state.flowNodes.get(component.id)!;
  if (node.fluid.phase !== 'vapor') {
    throw new Error(`[Factory] Compressor '${component.id}' is built holding ${node.fluid.phase} water. ` +
      `It squeezes a gas: fill it with one.`);
  }
  if (!(component.ratedInletDensity! > 0)) {
    component.ratedInletDensity =
      (node.fluid.mass + (node.fluid.ncg ? ncgTotalMass(node.fluid.ncg) : 0)) / node.volume;
  }
  pump.ratedInletDensity = component.ratedInletDensity;
}

/**
 * Create valve state from a valve component
 */
function createValveStateFromComponent(component: PlantComponent): ValveState | null {
  const valve = component as any;
  const seat = valve.seatDiameter;
  if (seat !== undefined && !(seat > 0 && seat <= valve.diameter)) {
    throw new Error(
      `[Factory] valve '${component.id}' has a seat bore of ${seat} m in a ${valve.diameter} m body - ` +
      `the opening through a seat is larger than zero and no larger than the body around it`
    );
  }

  return {
    id: component.id,
    position: valve.opening ?? 1.0,
    failPosition: 0,
    connectedFlowPath: '', // Set later when connections are processed
    ...(seat !== undefined ? { seatArea: Math.PI * seat * seat / 4 } : {}),
  };
}

/**
 * Rod geometry shared by thermal-node creation and the fuel-clad-coolant
 * heat path wiring. Everything derives from the rod design the user built;
 * the defaults reproduce a typical PWR (38k rods, 9.5 mm OD, 0.6 mm clad).
 */
/**
 * What a core's fuel is made of, as the material whose cp(T), k(T) and melting
 * point the thermal model needs.
 */
export function coreFuelMaterial(component: PlantComponent): FuelSolid {
  return fuelSolid(fuelMakeupOf(component as any));
}

/**
 * The pellet-clad gap of a rod core, as data for the conduction path.
 *
 * DEFAULTS TO CLOSED (width 0), which is the end-of-life state accident
 * analysis is normally run at - the user's own framing when this was asked
 * for. A closed gap is not infinite conductance: it is the asperity gas film
 * plus radiation plus (if a contact pressure is given) solid contact, which
 * comes out around 3e4 W/m2-K. Declaring `pelletCladGap` in microns opens it
 * and drops that to a few thousand, which is the beginning-of-life figure and
 * well over 100 K hotter in the pellet at full power.
 *
 * Helium fill unless the component says otherwise, expressed as a
 * GasComposition so the gap's conductivity comes from the same
 * mixtureThermalConductivity every other gas path in the model uses. Or
 * sodium (`gapFill`), as round metal fuel.
 */
export function coreFuelGap(component: PlantComponent): FuelGap {
  const c = component as any;
  const gap = defaultFuelGap(
    createGasComposition({ He: 1 }),
    (c.fillGasPressure ?? 20) * 1e5,          // bar -> Pa
  );
  gap.width = (c.pelletCladGap ?? 0) * 1e-6;  // microns -> m
  if (c.gapFill === 'sodium') gap.sodium = true;
  gap.contactPressure = (c.pelletContactPressure ?? 0) * 1e6;  // MPa -> Pa
  if (!(gap.width >= 0) || !(gap.contactPressure >= 0) || !(gap.fillGasPressure > 0)) {
    throw new Error(
      `[Factory] Core '${component.id}': pellet-clad gap is not physical - ` +
      `width ${c.pelletCladGap} um, contact pressure ${c.pelletContactPressure} MPa, ` +
      `fill-gas pressure ${c.fillGasPressure} bar. Widths and contact pressures must ` +
      `be zero or positive and the fill gas must have a pressure.`);
  }
  return gap;
}

/**
 * Turbulent heat transfer along a square lattice of rods, over a round tube's of
 * the same hydraulic diameter (Presser 1967, as in Todreas & Kazimi):
 *   0.9217 + 0.1478 P/D - 0.1130 exp(-7 (P/D - 1)),  1.05 <= P/D <= 1.9
 * 1.11 for a PWR's lattice. Correlations for this scatter widely (Weisman's
 * gives 1.4 there); this one covers the range a player can build. Rods further
 * apart than it was fitted to are given its value at the end of that range.
 */
export function rodBundleFactor(pitchRatio: number): number {
  const p = Math.min(pitchRatio, 1.9);
  return 0.9217 + 0.1478 * p - 0.1130 * Math.exp(-7 * (p - 1));
}

/**
 * What a core leaves for the coolant of a region of `volume` m³ and `boreRadius`
 * m: the volume less its rods, or less its pebbles and the side reflector that
 * stands inside the bore round a bed narrower than it.
 */
function coolantRoom(component: PlantComponent, volume: number, boreRadius: number): number {
  const c = component as any;
  let solid: number;
  let what: string;
  if (c.fuelForm === 'pebbles') {
    const { pebbleCount, pebbleDiameter, activeHeight } = corePebbleGeometry(component);
    const bed = coreCylinder(component).diameter / 2;
    const pebbleVolume = pebbleCount * (Math.PI / 6) * pebbleDiameter ** 3;

    // pebbleCount, pebbleDiameter, core diameter and activeFuelHeight are
    // four independent inputs, so they can disagree about how much bed
    // there is. Check them against each other rather than absorbing the
    // disagreement: the implied packing fraction cannot exceed the densest
    // possible sphere packing, pi/(3*sqrt(2)) = 0.7405 (FCC/HCP - random
    // close packing, which is what a poured bed gets, is only ~0.64).
    const bedVolume = Math.PI * bed * bed * activeHeight;
    const packing = pebbleVolume / bedVolume;
    const maxPacking = Math.PI / (3 * Math.SQRT2);
    if (!(packing <= maxPacking)) {
      throw new Error(
        `[Factory] Core '${component.id}': ${pebbleCount} pebbles of ` +
        `${(pebbleDiameter * 1000).toFixed(1)} mm occupy ${pebbleVolume.toFixed(2)} m3, ` +
        `which is ${(packing * 100).toFixed(1)}% of the ${bedVolume.toFixed(2)} m3 bed ` +
        `(${2 * bed} m across x ${activeHeight.toFixed(3)} m high). ` +
        `Spheres cannot pack denser than ${(maxPacking * 100).toFixed(1)}%, and a poured ` +
        `bed reaches about ${((1 - PEBBLE_BED_VOID_FRACTION) * 100).toFixed(0)}%. ` +
        `Fix pebbleCount, pebbleDiameter, core diameter or activeFuelHeight - ` +
        `these four have to agree.`);
    }

    const reflector = Math.max(bed, Math.min(boreRadius, bed + (c.reflectorThickness ?? 0)));
    solid = pebbleVolume +
      Math.PI * (reflector * reflector - bed * bed) * activeHeight;
    what = 'pebbles and reflector';
  } else {
    const { rodCrossSection, activeHeight, coreArea } = coreRodGeometry(component);
    solid = (rodCrossSection + (c.steelFraction ?? 0) * coreArea) * activeHeight;
    what = 'fuel rods';
  }
  if (!(solid < volume)) {
    throw new Error(
      `[Factory] Core '${component.id}': ${solid.toFixed(2)} m3 of ${what} leaves no room for coolant in ` +
      `the ${volume.toFixed(2)} m3 holding it. The core is taller than that region ` +
      `(${coreCylinder(component).activeHeight.toFixed(3)} m against ${c.height} m), or a stored volume ` +
      `contradicts its diameter.`);
  }
  return volume - solid;
}

export function coreRodGeometry(component: PlantComponent) {
  const vessel = component as any;
  const rodDiameter = vessel.rodDiameter ? vessel.rodDiameter / 1000 : 0.0095; // m
  const cladThickness = vessel.cladThickness ? vessel.cladThickness / 1000 : 0.0006; // m
  const rodCount = vessel.actualFuelRodCount ?? 38000;
  const { diameter: coreDiameter, activeHeight } = coreCylinder(component);
  // Pellet radius: neglect the ~0.08 mm pellet-clad gap width, unless it is
  // the wide one round metal fuel
  const sodiumGap = vessel.gapFill === 'sodium' ? (vessel.pelletCladGap ?? 0) * 1e-6 : 0;
  const pelletRadius = Math.max(1e-4, rodDiameter / 2 - cladThickness - sodiumGap);
  const rodOuterArea = Math.PI * rodDiameter * activeHeight * rodCount; // m²
  const pelletArea = 2 * Math.PI * pelletRadius * activeHeight * rodCount; // m²

  // The coolant PASSAGE through the bundle, which is not the open bore.
  // Rods occupy 36% of a PWR core's cross-section, so crediting them with
  // none of it under-reads the coolant velocity by that much; and the channel
  // the coolant actually runs in has a hydraulic diameter of 4*A_free over
  // the wetted perimeter (~17 mm for these numbers), not the 9.5 mm rod
  // diameter that Dittus-Boelter was being handed.
  //
  // A core narrower than its barrel or tank is baffled unless it says
  // otherwise: plates round it, as in a real PWR, close the gap and send all
  // the flow through the bundle. (See passageArea below for one without.)
  const coreRadius = coreDiameter / 2;
  const coreArea = Math.PI * coreRadius * coreRadius;
  const rodCrossSection = rodCount * Math.PI * rodDiameter * rodDiameter / 4;
  if (rodCrossSection >= 0.9 * coreArea) {
    throw new Error(
      `[Factory] Core '${component.id}': ${rodCount} rods of ${(rodDiameter * 1000).toFixed(1)} mm ` +
      `block ${(100 * rodCrossSection / coreArea).toFixed(0)}% of a ` +
      `${coreDiameter.toFixed(2)} m core. There is no room for coolant - reduce the rod ` +
      `count or diameter, or widen the core.`
    );
  }
  // (the steel of the boxes round bundles is in the way; its own surface is not counted)
  const boxes = (vessel.steelFraction ?? 0) * coreArea;
  if (!(boxes >= 0 && boxes < 0.9 * (coreArea - rodCrossSection))) throw new Error(`[Factory] Core '${component.id}': steel taking ${vessel.steelFraction} of the core leaves no room for coolant between its rods`);
  const freeFlowArea = coreArea - rodCrossSection - boxes;
  // Rods plus the wall around them. The wall is a rounding error against thousands
  // of rods but costs nothing to include.
  const wettedPerimeter = rodCount * Math.PI * rodDiameter + 2 * Math.PI * coreRadius;
  const flowHydraulicDiameter = (4 * freeFlowArea) / wettedPerimeter;

  // Without a baffle the node's flow divides between the bundle and the open
  // gap round it. Both have the same pressure drop, f L/D + (entrance and
  // exit) velocity heads each, so the gap's water goes faster. passageArea is
  // the area that gives the bundle's own velocity from the whole flow. (No
  // spacer grids are in this, so a real bundle would get rather less.)
  let passageArea = freeFlowArea;
  const bore = vessel.innerDiameter ?? vessel.width ?? coreDiameter;
  if (vessel.coreBaffle === false && bore > coreDiameter) {
    const gapArea = Math.PI * bore * bore / 4 - coreArea;
    const heads = (D: number) => 0.02 * activeHeight / D + 1.5;
    passageArea += gapArea * Math.sqrt(heads(flowHydraulicDiameter) / heads(4 * gapArea / (Math.PI * (bore + coreDiameter))));
  }

  return {
    passageArea,
    rodDiameter, cladThickness, sodiumGap, rodCount, activeHeight, pelletRadius,
    rodOuterArea, pelletArea, rodCrossSection, freeFlowArea, flowHydraulicDiameter, coreArea,
    bundleFactor: rodBundleFactor(Math.sqrt(coreArea / rodCount) / rodDiameter),
  };
}

/**
 * Spent-fuel rack geometry: the same rod bundle a core is made of, only
 * standing in a pool instead of a barrel. Derived from the stored assembly
 * count and the rod design, so nothing about the rack is a magic number:
 * the wetted surface is the rods' outside, the thermal mass is their pellets
 * plus their cladding, and the passage the pool water rises through is the
 * pool's own cross-section minus what the rods occupy.
 */
export function poolRackGeometry(component: PlantComponent) {
  const pool = component as any;
  const side = pool.side ?? 12;
  const rodDiameter = (pool.rodDiameter ?? 9.5) / 1000;      // m
  const cladThickness = (pool.cladThickness ?? 0.6) / 1000;  // m
  const rodCount = (pool.assemblyCount ?? 800) * (pool.rodsPerAssembly ?? 264);
  const activeHeight = pool.rackHeight ?? 3.66;              // m
  const bottomElevation = pool.rackBottomElevation ?? 0.5;   // m above the floor
  const pelletRadius = Math.max(1e-4, rodDiameter / 2 - cladThickness);

  const rodOuterArea = Math.PI * rodDiameter * activeHeight * rodCount;   // m2
  // UO2 pellets and Zircaloy cladding, at the densities the whole model shares
  const fuelMass = Math.PI * pelletRadius * pelletRadius * activeHeight * rodCount *
    SOLID_DENSITY['uo2'];
  const cladMass = Math.PI * cladThickness * (rodDiameter - cladThickness) *
    activeHeight * rodCount * SOLID_DENSITY['zircaloy'];

  const poolArea = side * side;
  const rodCrossSection = rodCount * Math.PI * rodDiameter * rodDiameter / 4;
  if (rodCrossSection >= 0.9 * poolArea) {
    throw new Error(
      `[Factory] Pool '${component.id}': ${rodCount} rods of ${(rodDiameter * 1000).toFixed(1)} mm ` +
      `block ${(100 * rodCrossSection / poolArea).toFixed(0)}% of a ${side.toFixed(1)} m square pool. ` +
      `There is no room for water - reduce the assembly count or widen the pool.`
    );
  }
  const freeFlowArea = poolArea - rodCrossSection;
  const wettedPerimeter = rodCount * Math.PI * rodDiameter + 4 * side;
  const flowHydraulicDiameter = (4 * freeFlowArea) / wettedPerimeter;

  return {
    rodDiameter, cladThickness, rodCount, activeHeight, bottomElevation, pelletRadius,
    rodOuterArea, fuelMass, cladMass, rodCrossSection, freeFlowArea, flowHydraulicDiameter,
    bundleFactor: rodBundleFactor(Math.sqrt(poolArea / rodCount) / rodDiameter),
  };
}

/**
 * Pebble-bed geometry: a packed bed of graphite spheres with dispersed TRISO
 * fuel kernels. The kernels are the fuel volume; the matrix graphite is the
 * (solid) moderator; the coolant fills the packing voids.
 */
export function corePebbleGeometry(component: PlantComponent) {
  const vessel = component as any;
  const pebbleDiameter = (vessel.pebbleDiameter ?? 60) / 1000; // m
  const pebbleCount = vessel.pebbleCount ?? 100000;
  const heavyMetalPerPebble = (vessel.heavyMetalPerPebble ?? 7) / 1000; // kg
  const { diameter, activeHeight } = coreCylinder(component);
  const pebbleVolume = (Math.PI / 6) * Math.pow(pebbleDiameter, 3); // m³ each
  // (the oxide's mass is used for UCO too, which is ~2% lighter)
  const solid = fuelDensity(fuelMakeupOf({ ...vessel, fuelForm: 'pebbles' }));
  const fuelMassPerPebble = heavyMetalPerPebble * solid.total / solid.heavyMetal;
  const kernelVolumePerPebble = fuelMassPerPebble / (solid.total * KERNEL_PACKING);
  const graphiteMassPerPebble =
    Math.max(0, pebbleVolume - kernelVolumePerPebble) * 1750; // kg (matrix graphite)
  const bedSurfaceArea = pebbleCount * Math.PI * pebbleDiameter * pebbleDiameter; // m²
  return {
    pebbleDiameter, pebbleCount, activeHeight,
    coreRadius: diameter / 2,
    fuelMass: pebbleCount * fuelMassPerPebble,
    fuelVolume: pebbleCount * kernelVolumePerPebble,
    graphiteMass: pebbleCount * graphiteMassPerPebble,
    solidModeratorVolume: pebbleCount * Math.max(0, pebbleVolume - kernelVolumePerPebble),
    bedSurfaceArea,
  };
}

/**
 * Graphite reflector geometry: the shell between the active core cylinder
 * and a cylinder grown by `reflectorThickness` in every direction, so one
 * number covers the side, top and bottom reflectors together.
 *
 * The reflector is not just neutronics. It is a large graphite thermal mass
 * (hundreds of tonnes on a pebble bed - comparable to the fuel itself) and
 * it is the conduction path that carries decay heat from the core out to
 * the vessel wall when all forced cooling is gone. Without it the core has
 * nowhere to send heat but the coolant.
 */
export function coreReflectorGeometry(component: PlantComponent) {
  const vessel = component as any;
  const thickness = vessel.reflectorThickness ?? 0;
  const { diameter: coreDiameter, activeHeight } = coreCylinder(component);
  const coreRadius = coreDiameter / 2;
  const outerRadius = coreRadius + thickness;
  const outerHeight = activeHeight + 2 * thickness;

  const volume = Math.max(0,
    Math.PI * outerRadius * outerRadius * outerHeight -
    Math.PI * coreRadius * coreRadius * activeHeight);

  // Inner face: the cylindrical side the bed touches, plus the top and
  // bottom faces. Outer face: the corresponding surfaces of the grown
  // cylinder, which is what radiates to the vessel wall.
  const innerArea = 2 * Math.PI * coreRadius * activeHeight +
    2 * Math.PI * coreRadius * coreRadius;
  const outerArea = 2 * Math.PI * outerRadius * outerHeight +
    2 * Math.PI * outerRadius * outerRadius;

  // Volume-mean radius of the annulus - where the lumped node's temperature
  // effectively sits, and therefore the endpoint of the inner-half
  // conduction path from the core-facing surface.
  const midRadius = Math.sqrt((coreRadius * coreRadius + outerRadius * outerRadius) / 2);

  // The reflector is carried as two shells split at half thickness: an
  // inner one against the core and an outer one against the cold side. One
  // lump has no resistance between its two faces, so it short-circuits the
  // hot core gas to the cold inlet gas through half a metre of graphite as
  // if the graphite were not there (some 6% of an Xe-100's power). Each
  // shell's temperature sits at its own volume-mean radius.
  const splitRadius = coreRadius + thickness / 2;
  const splitHeight = activeHeight + thickness;
  const innerVolume = Math.max(0,
    Math.PI * splitRadius * splitRadius * splitHeight -
    Math.PI * coreRadius * coreRadius * activeHeight);
  const volumeMean = (a: number, b: number) => Math.sqrt((a * a + b * b) / 2);

  return {
    thickness, coreRadius, outerRadius, activeHeight, outerHeight,
    volume, mass: volume * NBG_18.density,
    innerArea, outerArea, midRadius,
    splitRadius, splitHeight,
    innerMass: innerVolume * NBG_18.density,
    outerMass: (volume - innerVolume) * NBG_18.density,
    innerMidRadius: volumeMean(coreRadius, splitRadius),
    outerMidRadius: volumeMean(splitRadius, outerRadius),
  };
}

/**
 * Create thermal nodes for a reactor core. Fuel and cladding masses, areas,
 * and conduction lengths all come from the rod geometry rather than fixed
 * PWR constants, so small cores carry proportionally small thermal inertia.
 *
 * Pebble-bed cores get a fuel node (the dispersed TRISO kernels - tiny
 * thermal mass, fast Doppler response) and a graphite-matrix node in place
 * of cladding (huge thermal mass - the passive heat sink that makes pebble
 * beds walk-away safe). The matrix node keeps the `-clad` id so downstream
 * consumers (convection wiring, display) work unchanged.
 */
function createThermalNodesFromCore(
  component: PlantComponent, grid: CoreGrid, start: CoreStartProfile | undefined,
): ThermalNode[] {
  const vessel = component as any;
  const nodes: ThermalNode[] = [];

  if (vessel.fuelForm === 'pebbles') {
    // One kernel node and one matrix node per cell of the grid, which for a
    // 1 x 1 core is the `-fuel` / `-clad` pair it always had (core-cells.ts).
    return coreCellThermalNodes(
      (startsShutDown(vessel) ? { ...component, fuelTemperature: vessel.fluid?.temperature ?? 700 } : component) as any,
      grid, corePebbleGeometry(component), coreFuelMaterial(component), start);
  }

  const geo = coreRodGeometry(component);

  // Fuel material properties (UO2 default; 'metal' = uranium metal). cp and k
  // are correlations now, evaluated at the fuel's own starting temperature and
  // re-evaluated every step from there (specificHeatModel on the node,
  // rodConduction on the fuel-clad connection).
  const fuelMaterial = coreFuelMaterial(component);
  const cladMaterial = coreCladMaterial(component);
  const fuelStartT = startsShutDown(vessel) ? vessel.fluid?.temperature ?? 620 : vessel.fuelTemperature || 900;

  const fuelMass =
    Math.PI * geo.pelletRadius * geo.pelletRadius * geo.activeHeight * geo.rodCount *
    fuelDensity(fuelMakeupOf(component as any)).total;

  for (const cell of coreCells(grid)) {
  const f = cell.volumeFraction, where = grid.single ? '' : ` (level ${cell.level + 1}, ring ${cell.ring + 1})`;
  const wholeT = vessel.fluid?.temperature ?? 620, cladStartT = start?.gas[cell.level] ?? wholeT;
  // (a cell stands over its coolant in proportion to its power)
  const fuelT = grid.single ? fuelStartT : cladStartT + (fuelStartT - wholeT) * cell.powerFraction / f;

  // Fuel node. Metal uranium melts at 1405 K - one of its real drawbacks.
  nodes.push({
    id: cell.fuelNodeId,
    label: `${component.label || 'Core'} Fuel${where}`,
    temperature: fuelT,
    mass: fuelMass * f,
    ...solidNodeProperties(fuelMaterial, fuelT),
    characteristicLength: geo.pelletRadius,
    surfaceArea: geo.pelletArea * f,
    heatGeneration: 0, // Set by neutronics
    maxTemperature: fuelMelting(fuelMaterial).meltingPoint,
    ...fuelMelting(fuelMaterial),
  });

  // Cladding node. Starts at the coolant temperature: the clad's
  // thermal time constant against the coolant is well under a second, so any
  // other choice just injects a startup transient.
  const cladMass =
    Math.PI * geo.cladThickness * (geo.rodDiameter - geo.cladThickness) *
    geo.activeHeight * geo.rodCount * SOLID_DENSITY[cladMaterial];
  nodes.push({
    id: cell.matrixNodeId,
    label: `${component.label || 'Core'} Cladding${where}`,
    temperature: cladStartT,
    mass: cladMass * f,
    ...solidNodeProperties(cladMaterial, cladStartT),
    characteristicLength: geo.cladThickness,
    surfaceArea: geo.rodOuterArea * f,
    heatGeneration: 0,
    maxTemperature: 1500,
    ...(cladMaterial === 'zircaloy' ? { meltingPoint: 2100, latentHeatFusion: 225e3 } : { meltingPoint: 1700, latentHeatFusion: 250e3 }),
  });
  }

  return nodes;
}

// Default shutdown margin for auto-sized burnable poison: with no explicit
// poison or excess target on the component, poison is sized so that fully
// inserted rods leave this much subcriticality at the initial conditions
// (~1000 pcm, a typical tech-spec minimum).
const DEFAULT_SHUTDOWN_MARGIN = 0.01;

/** What the rods of a core are clad in. */
function coreCladMaterial(component: PlantComponent): 'zircaloy' | 'stainless-steel' {
  return (component as any).cladMaterial ?? 'zircaloy';
}

/** What the size of a core of rods in metal follows; undefined for any other core. */
function metalCoreExpansion(component: PlantComponent, state: SimulationState, fuelTemp: number): CoreExpansion | undefined {
  const core = component as any, own = state.flowNodes.get(component.id);
  if (core.fuelForm === 'pebbles' || !own?.fluid.coolant) return undefined;
  const around = state.flowNodes.get(core.containedBy);
  if (!around) throw new Error(`[Factory] Core '${component.id}' stands in ${coolantOf(own).name}, and has to stand in a vessel of it`);
  const levels = coreGrid(core).gasNodeIds, outlet = state.flowNodes.get(levels[levels.length - 1])!;
  const bottom = own.elevation + (core.coreBottomElevation ?? 0.5) - around.elevation, { activeHeight, diameter: coreDiameter } = coreCylinder(component), top = bottom + activeHeight;
  const head = own.elevation + core.height - around.elevation;
  return {
    fuel: coreFuelMaterial(component), plateNodeId: `${component.id}-plate`, outletNodeId: outlet.id, aroundNodeId: around.id,
    bottom, top,
    refFuel: fuelTemp, refPlate: around.fluid.temperature, refOutlet: outlet.fluid.temperature,
    overShare: coreDiameter / (2 * coreDiameter + 4 * activeHeight),
    drives: Math.max(0, head - top), wall: head - bottom, refWall: around.fluid.temperature,
  };
}


/**
 * Whether a core is built shut down: the player set the rods instead of asking
 * for the critical position. Nothing has been running, so its fuel stands at the
 * coolant's temperature, it has no decay heat, and its power is what its neutron
 * source makes.
 */
export function startsShutDown(core: { startCritical?: boolean; initializeCritical?: boolean }): boolean {
  return core.startCritical === false && !core.initializeCritical;
}

/** How much of its fuel stands in each level of a core of rods; undefined for a core in one piece, or of pebbles. */
function coolantSharesOf(component: PlantComponent): number[] | undefined {
  const grid = coreGrid(component as any);
  return grid.single || (component as any).fuelForm === 'pebbles' ? undefined
    : grid.cells.map(row => row.reduce((s, c) => s + c.volumeFraction, 0));
}

/**
 * Create neutronics state from a core component.
 *
 * With `initializeCritical: true` on the core component, the reactor starts
 * AT its operating point: feedback references are anchored to the actual
 * initial fuel/coolant state (so feedback reactivity is exactly 0 at t=0),
 * rods are placed at the critical position 1 - excess/worth, power is at
 * nominal, and precursors are at equilibrium. A rod controller then only has
 * to hold the point, not find it.
 *
 * @param state - simulation state built so far (coolant flow node and fuel
 *   thermal node for this core must already exist)
 */
function createNeutronicsFromCore(component: PlantComponent, state?: SimulationState, lattice?: LatticeParams, quiet = false): NeutronicsState {
  const console = quiet ? { log: () => {}, warn: () => {} } : globalThis.console;
  const vessel = component as any;

  // Rated thermal power: construction stores the user's setting as
  // thermalPower (W); nominalPower is accepted as an explicit override.
  const nominalPower = vessel.nominalPower ?? vessel.thermalPower ?? 1000e6;
  // Explicit worth (presets) wins; lattice cores derive it from the number
  // of rod banks below, before the poison sizing that depends on it.
  let controlRodWorth = vessel.controlRodWorth ?? 0.05;

  // Actual initial conditions (for critical initialization)
  const coolantNode = state?.flowNodes.get(component.id);
  // The coolant feedback reads: over every level of a nodalized core
  const coreCoolant = coolantNode && state
    ? coreCoolantAggregate(coreGrid(component as any).gasNodeIds, state, coolantSharesOf(component)) : undefined;
  // (over every cell, in a nodalized core: mean temperature, total mass)
  const fuelState = state && coreFuelState(state.thermalNodes, component.id);
  const fuelNode = fuelState && {
    temperature: fuelState.mean,
    mass: fuelState.nodes.reduce((s, n) => s + n.mass, 0),
  };

  // ---- Lattice-derived reactivity physics --------------------------------
  // When the core specifies its fuel design (enrichment / material), the
  // lattice model (simulation/lattice.ts) IS the feedback physics: the
  // params are stored on the neutronics state and k_eff is evaluated at the
  // live fuel temperature / coolant density every step - no linearization.
  // Explicit per-coefficient overrides (fuelTempCoeff/coolantDensityCoeff)
  // force the legacy linear path instead, since the nonlinear model cannot
  // honor a typed-in slope.
  let derivedCoeffs: ReturnType<typeof deriveNeutronics> | null = null;
  let latticeParams: LatticeParams | null = null;
  let expansion: CoreExpansion | undefined;
  let poisonWorth = 0;
  let excessReactivity = vessel.excessReactivity ?? 0;
  const grid = coreGrid(component as any);
  /** A core worked out in parts, as it is before its poison is sized and its rods placed. */
  let parts: NeutronicsState | undefined, rodsOut: number | undefined;

  const isPebbleBed = vessel.fuelForm === 'pebbles';
  const hasExplicitCoeffs =
    vessel.fuelTempCoeff !== undefined || vessel.coolantDensityCoeff !== undefined;
  if (vessel.enrichment !== undefined || vessel.fuelMaterial !== undefined || isPebbleBed) {
    const rodDiameterM = (vessel.rodDiameter ?? 9.5) / 1000;
    const rodCount = vessel.actualFuelRodCount ?? 38000;
    const { diameter: coreDiameter, activeHeight } = coreCylinder(component);
    expansion = state && metalCoreExpansion(component, state, fuelNode?.temperature ?? 900);
    // The density of the coolant's liquid and vapour (fluid.mass excludes
    // gas): a helium coolant does next to nothing to neutrons, so a gas-filled
    // core carries only its trace of steam here.
    const refModeratorDensity = coreCoolant?.density ?? 700;
    // In a pebble bed the kernels are the fuel, and the pebbles round them
    // graphite moderator.
    const pebbleGeo = isPebbleBed ? corePebbleGeometry(component) : null;
    latticeParams = {
      ...fuelMakeupOf(vessel),
      rodDiameter: isPebbleBed ? pebbleGeo!.pebbleDiameter : rodDiameterM,
      rodCount: isPebbleBed ? pebbleGeo!.pebbleCount : rodCount,
      coreDiameter,
      activeHeight,
      refModeratorDensity,
      refFuelTemp: fuelNode?.temperature ?? vessel.fuelTemperature ?? 600,
      ...(isPebbleBed ? {
        fuelVolume: pebbleGeo!.fuelVolume,
        grainDiameter: 0.0005, // TRISO kernel
        solidModeratorVolume: pebbleGeo!.solidModeratorVolume,
        refModeratorTemp: state && massWeightedTemp(coreCells(coreGrid(component as any)).map(c => c.matrixNodeId), state, 'the pebbles'),
      } : {
        cladThickness: coreRodGeometry(component).cladThickness,
        ...(coreRodGeometry(component).sodiumGap ? { sodiumGap: coreRodGeometry(component).sodiumGap } : {}),
        ...(vessel.cladMaterial !== undefined ? { cladMaterial: vessel.cladMaterial } : {}),
        ...(vessel.steelFraction ? { steelFraction: vessel.steelFraction } : {}),
      }),
      ...(coolantNode?.fluid.coolant !== undefined ? { coolant: coolantNode.fluid.coolant } : {}),
      refCoolantTemp: coreCoolant?.temperature,
      reflectorThickness: vessel.reflectorThickness ?? 0,
      ...(expansion ? { reflectorThickness: METAL_ROUND_CORE, reflectorSteel: vessel.reflectorSteel ?? STEEL_ROUND_CORE, refAroundDensity: coreStretch({ expansion } as NeutronicsState, state!, 0).aroundDensity } : {}),
    };
    if (lattice) latticeParams = lattice;
    derivedCoeffs = deriveNeutronics(latticeParams);

    // Cut into levels and rings, each is as it is, unless the design states
    // where its power is made or what its feedbacks come to.
    if (!grid.single && !hasExplicitCoeffs && vessel.powerShape === undefined) {
      if (!state) throw new Error(`[Factory] Core '${component.id}' is in parts, and there is no plant yet to read them from`);
      const banks = checkRodBanks(vessel.rodBanks, grid.nRings, component.id);
      const made: NeutronicsState = {
        coreId: component.id, latticeParams, ...(expansion ? { expansion } : {}), poisonWorth: 0, nominalPower, controlRodWorth, controlRodPosition: 1,
        promptNeutronLifetime: vessel.promptNeutronLifetime ?? derivedCoeffs.promptNeutronLifetime,
        delayedNeutronFraction: derivedCoeffs.delayedNeutronFraction, precursorDecayConstant: derivedCoeffs.precursorDecayConstant,
        coolantNodeIds: [...grid.gasNodeIds], ...(isPebbleBed ? {} : { coolantShares: coolantSharesOf(component) }),
        ...(isPebbleBed ? { moderatorNodeIds: coreCells(grid).map(c => c.matrixNodeId) } : {}), ...solidModeratorFeedback(component, state),
        regions: {
          levelBounds: grid.levelBounds, ringBounds: grid.ringBounds,
          cells: coreCells(grid).map(c => ({ fuel: c.fuelNodeId, ...(isPebbleBed ? { moderator: c.matrixNodeId } : {}), coolant: c.gasNodeId })),
          fuel: coreCells(grid).map((_, c, all) => all.map((_, d) => c === d ? 1 : 0)),
          banks: banks.map(b => ({ ...b, stuckAt: undefined })),
          rods: vessel.controlRodCount ?? 4,
          worthCurve: [], precursors: [],
        },
      } as unknown as NeutronicsState;
      made.regions!.precursors = corePoints(regionMesh(made)).map(() => 0);
      if (vessel.controlRodWorth !== undefined) made.regions!.rods = rodsWorth(made, state, vessel.controlRodWorth);
      const out = rodsOut = solveRegions(made, state, Infinity).rho;
      controlRodWorth = out - solveRegions({ ...made, controlRodPosition: 0 }, state, Infinity).rho;
      // Sized for rods that all move; what has stuck is then stuck
      made.regions!.banks = banks;
      made.regions!.worthCurve = rodWorthCurve(made, state, out);
      parts = made;
      console.log(`[Factory] Core '${component.id}' is worked out in ${grid.nLevels} levels by ${grid.nRings} rings: its rods, in ${made.regions!.banks.length} bank(s), are worth ${(controlRodWorth * 1e5).toFixed(0)} pcm`);
    } else if (vessel.rodBanks) {
      throw new Error(`[Factory] Core '${component.id}' says where its rod banks are, which takes a core cut into levels or rings (axialNodes, radialRings), ` +
        `with neither its power shape nor its feedback coefficients stated`);
    } else if (vessel.controlRodWorth === undefined) {
      // Control rod worth from the number of rod banks, each so many absorber
      // rods in the same cell as everything else (see BANK in lattice.ts).
      const rodBanks = vessel.controlRodCount ?? 4;
      controlRodWorth = deriveControlRodWorth(latticeParams, rodBanks);
      console.log(
        `[Factory] Core '${component.id}': rod worth ${(controlRodWorth * 1e5).toFixed(0)} pcm ` +
        `from ${rodBanks} banks`
      );
    }

    if (hasExplicitCoeffs) {
      console.log(
        `[Factory] Core '${component.id}' has explicit feedback coefficients - ` +
        `using the linear model (lattice used only for missing coefficient defaults)`
      );
      latticeParams = null;
    }

    // Burnable poison: a constant negative worth subtracted from the
    // lattice reactivity. Sizing precedence:
    //   1. burnablePoisonPcm on the component (user-set in construction)
    //   2. excessReactivity on the component = poison TARGET (legacy preset
    //      semantics: poison down to this much excess at initial conditions)
    //   3. default: rods fully inserted leave DEFAULT_SHUTDOWN_MARGIN of
    //      subcriticality at the initial conditions, i.e. excess is sized
    //      to (rod worth - margin)
    // Poison cannot be negative; a design below its target keeps its raw
    // (possibly negative) excess and simply cannot go critical as built.
    const rawExcess = rodsOut ?? derivedCoeffs.excessReactivity;
    if (vessel.burnablePoisonPcm !== undefined) {
      poisonWorth = Math.max(0, vessel.burnablePoisonPcm * 1e-5);
    } else if (vessel.excessReactivity !== undefined) {
      poisonWorth = Math.max(0, rawExcess - vessel.excessReactivity);
    } else {
      poisonWorth = Math.max(0, rawExcess - (controlRodWorth - DEFAULT_SHUTDOWN_MARGIN));
    }
    excessReactivity = rawExcess - poisonWorth;
    if (parts) parts.poisonWorth = poisonWorth;
    console.log(
      `[Factory] Core '${component.id}' lattice: k_eff=${derivedCoeffs.kEffRef.toFixed(3)} ` +
      `(mod ratio ${derivedCoeffs.moderationRatio.toFixed(2)}${derivedCoeffs.overModerated && !expansion ? ', OVER-moderated' : ''}), ` +
      `raw excess ${(rawExcess * 1e5).toFixed(0)} pcm, poison ${(poisonWorth * 1e5).toFixed(0)} pcm ` +
      `-> excess ${(excessReactivity * 1e5).toFixed(0)} pcm, Doppler ${(derivedCoeffs.fuelTempCoeff * 1e5).toFixed(2)} pcm/K, ` +
      `density ${(derivedCoeffs.coolantDensityCoeff * 1e5).toFixed(2)} pcm/(kg/m³)`
    );
    if (rawExcess < 0) {
      console.warn(
        `[Factory] Core '${component.id}' is SUBCRITICAL as designed ` +
        `(k_eff=${derivedCoeffs.kEffRef.toFixed(3)}) - it cannot reach criticality even with rods out`
      );
    } else if (excessReactivity < 0) {
      console.warn(
        `[Factory] Core '${component.id}' is OVER-POISONED: burnable poison ` +
        `${(poisonWorth * 1e5).toFixed(0)} pcm exceeds the raw excess ` +
        `${(rawExcess * 1e5).toFixed(0)} pcm - it cannot go critical at the initial conditions`
      );
    }
  }

  // Reference conditions. On the lattice path these anchor the reactivity
  // BREAKDOWN attribution and the small spectral coolant-temperature term;
  // they must match the state the lattice params were derived at so that
  // "excess" means reactivity at the initial conditions. On the linear path
  // they anchor the feedback physics itself (legacy defaults preserved for
  // presets without initializeCritical).
  let refFuelTemp = 887;
  let refCoolantTemp = 520;
  let refCoolantDensity = 750;
  if (latticeParams) {
    refFuelTemp = latticeParams.refFuelTemp;
    refCoolantDensity = latticeParams.refModeratorDensity;
    refCoolantTemp = coreCoolant?.temperature ?? refCoolantTemp;
  }
  let rodPosition = vessel.controlRodPosition ?? 0.8;
  let power = nominalPower;

  if (vessel.initializeCritical) {
    if (!coreCoolant || !fuelNode) {
      throw new Error(
        `[Factory] Core '${component.id}' has initializeCritical but its coolant/fuel nodes ` +
        `were not created first - cannot anchor feedback references`
      );
    }
    // Anchor feedback references at the initial state: feedback rho = 0 now
    refFuelTemp = fuelNode.temperature;
    // On a nodalized core these must be the SAME aggregate the feedback
    // reads every step (total water over total volume), or the density term
    // starts non-zero and the preset is not critical where it claims to be.
    refCoolantTemp = coreCoolant.temperature;
    refCoolantDensity = coreCoolant.density;
    // Critical position: rho = excess - worth*(1 - pos) = 0
    rodPosition = parts ? criticalRods(parts, state!, console) : 1 - excessReactivity / controlRodWorth;
    if (rodPosition < 0.05 || rodPosition > 0.95) {
      if (derivedCoeffs) {
        // Lattice-derived margin: a marginal/subcritical DESIGN is a valid
        // player outcome, not a config error - start with rods out and let
        // the plant show it can't reach power.
        console.warn(
          `[Factory] Core '${component.id}': critical rod position ${rodPosition.toFixed(3)} ` +
          `out of control range - design has ${rodPosition > 0.95 ? 'insufficient excess reactivity' : 'excess beyond rod worth'}`
        );
        rodPosition = Math.max(0, Math.min(1, rodPosition));
      } else {
        throw new Error(
          `[Factory] Core '${component.id}': critical rod position ${rodPosition.toFixed(3)} is ` +
          `outside [0.05, 0.95] - excessReactivity (${excessReactivity}) vs rod worth ` +
          `(${controlRodWorth}) leaves no control margin`
        );
      }
    }
    power = vessel.initialPower ?? nominalPower;
    console.log(
      `[Factory] Core '${component.id}': initialized critical at rods=${(rodPosition * 100).toFixed(1)}%, ` +
      `P=${(power / 1e6).toFixed(0)} MW, refs T_fuel=${refFuelTemp.toFixed(0)}K ` +
      `T_cool=${refCoolantTemp.toFixed(0)}K rho_cool=${refCoolantDensity.toFixed(0)}kg/m³`
    );
  }

  // Presets without a fuel design get a light-water core's
  const promptNeutronLifetime = vessel.promptNeutronLifetime ?? derivedCoeffs?.promptNeutronLifetime ?? 2e-5;
  const delayedNeutronFraction = derivedCoeffs?.delayedNeutronFraction ?? 0.0065;
  const precursorDecayConstant = derivedCoeffs?.precursorDecayConstant ?? 0.08;
  // Precursor equilibrium for the initial power: dC/dt = 0 => C = beta*N/(lambda*Lambda)
  // (unchanged by the neutron source - the source enters dN/dt, not dC/dt)
  const precursorConcentration =
    (delayedNeutronFraction * (power / nominalPower)) /
    (precursorDecayConstant * promptNeutronLifetime);

  // ---- Neutron source ----------------------------------------------------
  // Heavy metal in the core, from the fuel node's mass and the fuel compound
  const makeup = fuelMakeupOf(vessel), solidFuel = fuelDensity(makeup);
  const heavyMetalMass = (fuelNode?.mass ?? 0) * solidFuel.heavyMetal / solidFuel.total; // kg
  const spontaneousFissionSource = heavyMetalMass * ownNeutrons(makeup);
  const irradiatedFuelSource = heavyMetalMass * IRRADIATED_FUEL_SOURCE_PER_KG_HM;
  const startupSourceRate = vessel.startupSourceNps ?? DEFAULT_STARTUP_SOURCE_RATE;
  if (!(startupSourceRate >= 0) || !isFinite(startupSourceRate)) {
    throw new Error(
      `[Factory] Core '${component.id}': startupSourceNps=${vessel.startupSourceNps} is not a ` +
      `non-negative neutron emission rate`
    );
  }

  // Coefficient fields: physics for the linear path, diagnostic slopes at
  // the reference point for the lattice path.
  const fuelTempCoeff = vessel.fuelTempCoeff ?? derivedCoeffs?.fuelTempCoeff ?? -2.5e-5;
  const coolantTempCoeff = vessel.coolantTempCoeff ?? derivedCoeffs?.coolantTempCoeff ?? -1e-5;
  const coolantDensityCoeff = vessel.coolantDensityCoeff ?? derivedCoeffs?.coolantDensityCoeff ?? 0.001;
  const initFuelTemp = fuelNode?.temperature ?? refFuelTemp;
  // (the aggregate the feedback reads every step, as for the references above)
  const initCoolantTemp = coreCoolant?.temperature ?? refCoolantTemp;
  const initCoolantDensity = coreCoolant?.density ?? refCoolantDensity;

  // A nodalized core (core-grid.ts) feeds reactivity the mass-weighted mean
  // over its cells and distributes power across them, from the lists below.
  // `fuelNodeId` and `coolantNodeId` name its first cell and bottom level.
  const cellLists = grid.single ? (isPebbleBed ? { moderatorNodeIds: [grid.cells[0][0].matrixNodeId] } : {}) : {
    fuelNodeIds: coreCells(grid).map(c => c.fuelNodeId),
    // (round rods the moderator is the coolant)
    ...(isPebbleBed ? { moderatorNodeIds: coreCells(grid).map(c => c.matrixNodeId) } : {}),
    coolantNodeIds: [...grid.gasNodeIds],
    ...(isPebbleBed ? {} : { coolantShares: coolantSharesOf(component) }),
    cellShares: Object.fromEntries(coreCells(grid).map(c => [
      c.fuelNodeId, { power: c.powerFraction, inventory: c.inventoryFraction },
    ])),
  };

  const neutronics: NeutronicsState = {
    // Link to this specific core
    coreId: component.id,
    fuelNodeId: grid.cells[0][0].fuelNodeId,
    coolantNodeId: component.id, // The vessel's flow node
    ...cellLists,

    power,
    nominalPower,
    reactivity: 0, // set from the shared computation below
    promptNeutronLifetime,
    delayedNeutronFraction,
    precursorConcentration,
    precursorDecayConstant,
    spontaneousFissionSource,
    irradiatedFuelSource,
    startupSourceRate,
    fuelTempCoeff,
    coolantTempCoeff,
    coolantDensityCoeff,
    // A design may state what warmer graphite does, as a fixed slope; where it
    // does not, that comes out of the lattice with everything else.
    ...(state ? solidModeratorFeedback(component, state) : {}),
    latticeParams: latticeParams ?? undefined,
    ...(expansion && latticeParams ? { expansion } : {}),
    poisonWorth: latticeParams ? poisonWorth : undefined,
    ...(parts ? { regions: parts.regions } : {}),
    refFuelTemp,
    refCoolantTemp,
    refCoolantDensity,
    controlRodPosition: rodPosition,
    controlRodWorth,
    excessReactivity,
    // Decay heat starts at the steady-state value for the power the core is
    // running at initially: ~6.6% of that power (the sum of the group
    // fractions), split across the fission-product groups. `decayHeatPower` overrides the basis for "started low but
    // recently ran high." A core that starts shut down (power ~ 0) begins near
    // zero and the group model (dQ_g/dt = lambda_g*(f_g*P - Q_g)) ramps it up
    // toward ~6.6% of power as the reactor comes up.
    decayHeatPools: DECAY_HEAT_GROUPS.map(
      g => g.fraction * (vessel.decayHeatPower ?? power)
    ),
    scrammed: false,
    scramTime: -1,
    scramReason: '',
    reactivityBreakdown: {
      excess: 0, controlRods: 0, doppler: 0, coolantTemp: 0, coolantDensity: 0,
    },
    diagnostics: {
      fuelTemp: initFuelTemp,
      coolantTemp: initCoolantTemp,
      coolantDensity: initCoolantDensity,
    },
  };

  const initInputs = {
    fuelTemp: initFuelTemp,
    coolantTemp: initCoolantTemp,
    coolantDensity: initCoolantDensity,
    relocatedFuelFraction: 0,
  };

  // startCritical (construction default): place the rods where TOTAL
  // reactivity is exactly zero at the initial conditions. Everything except
  // the rod term is position-independent, so evaluate rods-out and solve
  // rho = base - worth*(1 - pos) = 0 directly. Exact on both feedback
  // paths, boron included. initializeCritical (presets) already did its
  // own positioning above and takes precedence.
  if (parts && vessel.startCritical && !vessel.initializeCritical) {
    neutronics.controlRodPosition = Math.max(0, Math.min(1, criticalRods(parts, state!, console)));
  } else if (vessel.startCritical && !vessel.initializeCritical) {
    neutronics.controlRodPosition = 1;
    const base = computeReactivityComponents(neutronics, initInputs).total;
    let pos = 1 - base / controlRodWorth;
    if (pos < 0 || pos > 1) {
      console.warn(
        `[Factory] Core '${component.id}': cannot start critical - rods-out reactivity ` +
        `${(base * 1e5).toFixed(0)} pcm vs rod worth ${(controlRodWorth * 1e5).toFixed(0)} pcm ` +
        `puts the critical position at ${(pos * 100).toFixed(1)}%. ` +
        (pos > 1
          ? 'Core is subcritical even with rods fully out.'
          : 'Excess exceeds rod worth - core is supercritical even with rods fully in.')
      );
      pos = Math.max(0, Math.min(1, pos));
    } else {
      console.log(
        `[Factory] Core '${component.id}': rods start at critical position ` +
        `${(pos * 100).toFixed(1)}% withdrawn (rho = 0)`
      );
    }
    neutronics.controlRodPosition = pos;
  }

  // Evaluate the reactivity breakdown at the initial state with the SAME
  // function the rate operator uses, so the debug display shows real values
  // at t=0 and critical initialization starts at exactly rho = 0.
  const init = parts ? regionStart(neutronics, state!) : computeReactivityComponents(neutronics, initInputs);

  // Shut down, the fission rate is the source multiplied: N = S Λ / -rho, with
  // the precursors in balance with it. With the rods set where the core is NOT
  // subcritical there is no such balance; it starts from the one it had before
  // they were pulled there (or, if even all of them would not hold it, from the
  // source alone) and runs away from it.
  if (startsShutDown(vessel)) {
    neutronics.power = 0;
    neutronics.decayHeatPools = DECAY_HEAT_GROUPS.map(g => g.fraction * (vessel.decayHeatPower ?? 0));
    const rodsIn = parts ? solveRegions({ ...neutronics, controlRodPosition: 0 }, state!, Infinity).rho : init.total - controlRodWorth * rodPosition;
    const rho = init.total < 0 ? init.total : rodsIn < 0 ? rodsIn : -1;
    const N = normalizedNeutronSource(neutronics) * promptNeutronLifetime / -rho;
    neutronics.power = N * nominalPower;
    neutronics.precursorConcentration = delayedNeutronFraction * N / (precursorDecayConstant * promptNeutronLifetime);
    if (parts) {
      const S = normalizedNeutronSource(neutronics), at = { ...neutronics, controlRodPosition: init.total < 0 ? rodPosition : 0 };
      const made = init.total < 0 || rodsIn < 0 ? sourceDriven(at, state!) : solveRegions(at, state!, Infinity).shape.map(x => x * S);
      holdPrecursors(neutronics, made);
      shareOutPower(neutronics, made);
      neutronics.power = made.reduce((a, b) => a + b, 0) * promptNeutronLifetime * nominalPower;
    }
    console.log(
      `[Factory] Core '${component.id}': starts shut down, rods ${(100 * rodPosition).toFixed(0)}% withdrawn, ` +
      `reactivity ${(init.total * 1e5).toFixed(0)} pcm, ${neutronics.power.toPrecision(3)} W of fission`);
    if (!(init.total < 0)) {
      console.warn(`[Factory] Core '${component.id}': NOT subcritical at that rod position - its power will rise from the start`);
    }
  }
  neutronics.reactivity = init.total;
  neutronics.reactivityBreakdown = init.breakdown;

  return neutronics;
}

/**
 * How a core in parts starts: with its power where its neutrons put it, and every
 * part as warm as that makes it. Each follows from the other, so it is filled on a
 * copy of the plant, over and over, until they agree. The lattice is the one it was
 * first filled with: only where its table is centred hangs on how warm that was.
 */
function settledCore(
  component: PlantComponent, built: CoreGrid, state: SimulationState,
  fill: (state: SimulationState, grid: CoreGrid, lattice?: LatticeParams, quiet?: boolean) => void,
): { grid: CoreGrid; lattice?: LatticeParams } {
  if (built.single || startsShutDown(component as any)) return { grid: built };
  const flowNodes = structuredClone(state.flowNodes);
  let grid = built, lattice: LatticeParams | undefined;
  for (let round = 0; ; round++) {
    const copy = { ...state, flowNodes: structuredClone(flowNodes), thermalNodes: new Map(state.thermalNodes), flowConnections: [...state.flowConnections] };
    fill(copy, grid, lattice, true);
    const n = copy.neutronics;
    if (!n.regions) return { grid: built };
    lattice = n.latticeParams;
    const off = Math.max(...coreCells(grid).map(c => Math.abs(n.cellShares![c.fuelNodeId].power - c.powerFraction)));
    if (off < 1e-4) return { grid, lattice };
    if (round > 60) throw new Error(`[Factory] Core '${component.id}': its power and its temperatures do not settle (${off} of the power still moves)`);
    // (half way: where it is made, it warms, and is made less)
    grid = { ...grid, cells: grid.cells.map(row => row.map(c => ({ ...c, powerFraction: (c.powerFraction + n.cellShares![c.fuelNodeId].power) / 2 }))) };
  }
}

/** The rod position a core in parts is critical at, or all out, or all in, if it is at none. */
function criticalRods(n: NeutronicsState, state: SimulationState, console: Pick<Console, 'log' | 'warn'>): number {
  const found = criticalPosition(n, state);
  if (found.position !== undefined) {
    console.log(`[Factory] Core '${n.coreId}': critical with its rods ${(100 * found.position).toFixed(1)}% withdrawn`);
    return found.position;
  }
  console.warn(`[Factory] Core '${n.coreId}': cannot start critical - its reactivity is ${(found.out * 1e5).toFixed(0)} pcm with the rods all out and ` +
    `${(found.in * 1e5).toFixed(0)} with them in: ` + (found.out < 0 ? 'subcritical even with rods fully out' : 'supercritical even with rods fully in'));
  return found.out < 0 ? 1 : 0;
}

/** A core in parts at the power it starts at, in the shape it has with its rods where they are, and delayed neutrons to match. */
function regionStart(n: NeutronicsState, state: SimulationState): Pick<ReturnType<typeof computeReactivityComponents>, 'total' | 'breakdown'> {
  const { rho, shape } = solveRegions(n, state, Infinity), excess = n.excessReactivity!, controlRods = rodCurve(n.regions!.worthCurve, n.controlRodPosition).rho;
  holdPrecursors(n, shape.map(x => x * n.power / n.nominalPower / n.promptNeutronLifetime));
  shareOutPower(n, shape);
  return { total: rho, breakdown: { excess, controlRods, doppler: 0, coolantTemp: 0, coolantDensity: 0, together: rho - excess - controlRods } };
}

/**
 * The solid-moderator and reflector feedback a graphite-moderated core
 * declares, bound to the thermal nodes that carry those temperatures.
 *
 * Returns nothing at all unless the component declares the coefficients, so
 * a water reactor is untouched: its moderator is its coolant, already
 * carried by the density term.
 *
 * The reference temperatures default to the nodes' own initial temperatures,
 * which is what makes the feedback zero at t=0 - the coefficients are slopes
 * about the state the preset was built at, so a preset that starts at its
 * design point starts with no moderator or reflector reactivity and only
 * departs as the graphite moves.
 */
function solidModeratorFeedback(
  component: PlantComponent, state: SimulationState,
): {
  moderatorTempCoeff?: number; reflectorTempCoeff?: number;
  moderatorNodeId?: string; reflectorNodeIds?: string[];
  refModeratorTemp?: number; refReflectorTemp?: number;
} {
  const v = component as any;
  if (v.moderatorTempCoeff === undefined && v.reflectorTempCoeff === undefined) return {};
  const out: ReturnType<typeof solidModeratorFeedback> = {};

  if (v.moderatorTempCoeff !== undefined) {
    // The pebble matrix. It keeps the `-clad` id for historical reasons (see
    // createThermalNodesFromCore) but it IS the graphite moderator. A
    // nodalized core has one matrix node per cell, and the reference
    // temperature has to be the SAME mass-weighted aggregate the feedback
    // will read, or the feedback does not start at zero.
    const grid = coreGrid(component as any);
    const ids = coreCells(grid).map(c => c.matrixNodeId);
    for (const nodeId of ids) {
      if (!state.thermalNodes.get(nodeId)) {
        throw new Error(
          `[Factory] Core '${component.id}' declares moderatorTempCoeff but has no solid ` +
          `moderator node ('${nodeId}'). Only a pebble-bed core builds one; a rod core's ` +
          `moderator is its coolant.`);
      }
    }
    out.moderatorTempCoeff = v.moderatorTempCoeff;
    out.moderatorNodeId = ids[0];
    out.refModeratorTemp = v.refModeratorTemp ??
      massWeightedTemp(ids, state, 'the moderator cells');
  }

  // The reflector is NOT bound here: its thermal nodes are built by
  // createReflectorThermalNodes, a post-pass that runs after this, so they do
  // not exist yet. bindReflectorFeedback does it there.
  if (out.moderatorTempCoeff !== undefined) {
    console.log(
      `[Factory] Core '${component.id}' moderator feedback: ` +
      `${(out.moderatorTempCoeff * 1e5).toFixed(2)} pcm/K off ${out.moderatorNodeId} ` +
      `(ref ${out.refModeratorTemp?.toFixed(0)} K)`);
  }
  return out;
}

/**
 * Bind a core's reflector temperature feedback to the reflector nodes, once
 * those exist. Called from createReflectorThermalNodes, which builds them.
 *
 * Separate from solidModeratorFeedback purely because of build order: the
 * neutronics state is assembled before the reflector post-pass runs, so the
 * coefficient is declared on the component early and wired to its nodes here.
 */
function bindReflectorFeedback(
  component: PlantComponent, state: SimulationState, ids: string[],
): void {
  const v = component as any;
  if (v.reflectorTempCoeff === undefined) return;
  const n = state.neutronics;
  if (!n || n.coreId !== component.id) return;
  const present = ids.filter(id => state.thermalNodes.has(id));
  if (present.length === 0) {
    throw new Error(
      `[Factory] Core '${component.id}' declares reflectorTempCoeff but none of its reflector ` +
      `nodes (${ids.join(', ')}) was built. Set reflectorThickness so the reflector exists as ` +
      `thermal mass, or drop the coefficient.`);
  }
  let m = 0, mT = 0;
  for (const id of present) {
    const node = state.thermalNodes.get(id)!;
    m += node.mass; mT += node.mass * node.temperature;
  }
  n.reflectorTempCoeff = v.reflectorTempCoeff;
  n.reflectorNodeIds = present;
  n.refReflectorTemp = v.refReflectorTemp ?? (m > 0 ? mT / m : undefined);
  console.log(
    `[Factory] Core '${component.id}' reflector feedback: ` +
    `${(v.reflectorTempCoeff * 1e5).toFixed(2)} pcm/K off ${present.join('+')} ` +
    `(ref ${n.refReflectorTemp?.toFixed(0)} K, ${(m / 1000).toFixed(0)} t)`);
}

/**
 * Create thermal node for heat exchanger tubes
 */
/** Tube-metal thermal node for bundle `b` (0-based). The exchanger's metal is
 *  split evenly between its bundles, like the tubing it represents. */
function createHeatExchangerThermalNode(component: PlantComponent, b: number): ThermalNode {
  const hx = component as any;
  const nBundles = hxBundleCount(hx);

  // The metal starts BETWEEN its two fluids, not at a fixed 570 K: tube
  // walls live at the film-weighted mean of what they separate, and a
  // hardcoded seed made every exchanger open with a thermal shock scaled by
  // 50 t of metal - the feedwater heater's (474-K water, 570-K 'seed') was
  // a 500 MW torch that blew the feed train to 270 bar in half a second.
  const seedTubeT = hx.tubeFluid?.temperature || hx.primaryFluid?.temperature || 570;
  const seedShellT = hx.shellFluid?.temperature || hx.secondaryFluid?.temperature || seedTubeT;
  const tubes = hxTubeVolumes(hx, hxTubeBore(hx, hx.tubeOD || 0.022));
  // Tubing is austenitic (304/316/Inconel/800H) unless the exchanger declares
  // a ferritic steel, as feedwater heaters do. An undeclared material stays
  // austenitic here: that is what steam generator tubing is made of.
  const tubeSolid: SolidMaterial = hx.material === 'low-alloy-steel' ? 'carbon-steel' : 'stainless-steel';
  return {
    id: hxTubeMetalId(component.id, b),
    label: nBundles > 1
      ? `${component.label || 'HX'} Bundle ${b + 1} Tubes`
      : `${component.label || 'HX'} Tubes`,
    temperature: 0.5 * (seedTubeT + seedShellT),
    // The metal between the tubes' OD and their bore, over the same length the
    // tube volume, heat area and friction use. It was a fixed 50 t for every
    // exchanger - about right for a PWR steam generator, nine times the
    // tubing in a small feedwater heater.
    mass: (tubes.displaced - tubes.inside) * SOLID_DENSITY[tubeSolid] / nBundles,
    ...solidNodeProperties(tubeSolid, 0.5 * (seedTubeT + seedShellT)),
    characteristicLength: 0.001,
    surfaceArea: (hx.tubeCount || 1000) * 0.5 / nBundles,
    heatGeneration: 0,
    maxTemperature: 900,
  };
}

/**
 * Bundle `b` of a sectioned exchanger (operators/sectioned-exchanger.ts): its
 * metal in equal zones along the tubes, from the bottom (or left) end, or the
 * first port of a U-tube, each with a pair to the tube fluid and one to the
 * shell's.
 */
function addSectionedBundle(component: PlantComponent, b: number, state: SimulationState): void {
  const hx = component as any, N = EXCHANGER_ZONES, nBundles = hxBundleCount(hx);
  const tubeNodeId = hxTubeNodeId(component.id, b), metalId = hxTubeMetalId(component.id, b), shellNodeId = `${component.id}-shell`;
  const tube = state.flowNodes.get(tubeNodeId), metal = state.thermalNodes.get(metalId);
  if (!tube || !metal) throw new Error(`[Factory] ${component.id}: bundle ${b + 1} has no tube or metal to put in sections`);
  const uTube = hx.hxType === 'utube';
  tube.sections = { shellNodeId, shellShare: 1 / nBundles, uTube };
  state.thermalNodes.delete(metalId);
  const tubeOD = hx.tubeOD || 0.022, bore = hxTubeInnerDiameter(tubeOD);
  const length = Math.PI * hxTubeLength(hx) * (hx.tubeCount || 1000) / nBundles / N;
  const standing = (hx.height || 5) - 0.6, upright = hxIsVertical(hx);
  for (let k = 0; k < N; k++) {
    const thermalNodeId = hxTubeZoneId(component.id, b, k);
    const start = (component as HeatExchangerComponent).tubeZoneTemperatures?.[b]?.[k] ?? metal.temperature;
    state.thermalNodes.set(thermalNodeId, {
      ...metal, id: thermalNodeId, label: `${metal.label}, section ${k + 1} of ${N}`, temperature: start,
      mass: metal.mass / N, surfaceArea: metal.surfaceArea / N,
    });
    state.convectionConnections.push({
      id: `convection-${tubeNodeId}-z${k + 1}`, thermalNodeId, flowNodeId: tubeNodeId,
      surfaceArea: length * bore, characteristicDiameter: tubeOD, section: { tubeNodeId, side: 'tube', zone: k },
    });
    // How high up the shell this stretch of tube is, for a shell part full
    const rows = uTube ? N / 2 : N, row = uTube ? Math.min(k, N - 1 - k) : k;
    state.convectionConnections.push({
      id: `convection-${metalId}-z${k + 1}-shell`, thermalNodeId, flowNodeId: shellNodeId, obstacle: true,
      surfaceArea: length * tubeOD, characteristicDiameter: tubeOD, section: { tubeNodeId, side: 'shell', zone: k },
      tubeBottomElevation: 0.3 + (upright ? standing * row / rows : 0),
      tubeHeight: upright ? standing / rows : standing,
    });
  }
}

/**
 * Where each line meets a sectioned exchanger's bundle, which says which way
 * each stream runs along it. Straight and helical tubes: their ports are its
 * two ends. A U-tube's are the two ends of the way round, both at the shell's
 * bottom (or left). The bundle fills the shell between its outermost nozzles,
 * by their heights in an upright one, or as drawn.
 */
function placeLinesOnBundles(plantState: PlantState, state: SimulationState, connectionIds: string[]): void {
  interface Nozzle { port: string; drawn: number; height: number; put: (x: number) => void }
  const shells = new Map<string, Nozzle[]>();
  const flows = new Map(state.flowConnections.map(c => [c.id, c]));
  plantState.connections.forEach((line, i) => {
    const flow = flows.get(connectionIds[i]);
    if (!flow) return;
    for (const isTo of [false, true]) {
      const hx = plantState.components.get(isTo ? line.toComponentId : line.fromComponentId) as any;
      if (hx?.type !== 'heatExchanger' || hx.tubeModel !== 'sectioned') continue;
      const portId = isTo ? line.toPortId : line.fromPortId, upright = hxIsVertical(hx);
      const port = hx.ports?.find((p: { id: string }) => p.id === portId);
      if (!port) throw new Error(`[Factory] Heat exchanger '${hx.id}' has no port '${portId}', so which end of its tubes that is cannot be told.`);
      const drawn = upright ? -port.position.y : port.position.x;
      const put = (x: number): void => { if (isTo) flow.toBundlePosition = x; else flow.fromBundlePosition = x; };
      if (portId.includes('-tube')) {
        put(hx.hxType === 'utube' ? (/-tube-2(-b\d+)?$/.test(portId) ? 1 : 0) : drawn > 0 ? 1 : 0);
        continue;
      }
      const list = shells.get(hx.id) ?? [];
      list.push({ port: portId, drawn, height: upright ? (isTo ? flow.toElevation : flow.fromElevation) ?? NaN : NaN, put });
      shells.set(hx.id, list);
    }
  });
  for (const [id, nozzles] of shells) {
    const by = (at: (n: Nozzle) => number): boolean => {
      const lo = Math.min(...nozzles.map(at)), hi = Math.max(...nozzles.map(at));
      if (!(hi > lo)) return false;
      for (const n of nozzles) n.put((at(n) - lo) / (hi - lo));
      return true;
    };
    if (by(n => n.height) || by(n => n.drawn)) continue;
    // One nozzle, or several lines on one: nothing runs along the tubes
    if (new Set(nozzles.map(n => n.port)).size === 1) { for (const n of nozzles) n.put(0.5); continue; }
    throw new Error(`[Factory] Heat exchanger '${id}' is in sections, and its shell's nozzles are all at the same place ` +
      `along the tubes, so which way the shell's stream runs cannot be told. Put them at different heights.`);
  }
}

/**
 * Create the tube-side flow node for bundle `b` (0-based) of a heat exchanger.
 *
 * The exchanger's tube count, tube volume and flow area are TOTALS split
 * evenly between bundles, so adding bundles subdivides the exchanger instead
 * of enlarging it - the shell holds the same amount of tubing either way, and
 * the shell-side blockage check (below) stays consistent with it.
 */
function createHeatExchangerTubeNode(component: PlantComponent, b: number): FlowNode {
  const hx = component as any;
  const elevation = absoluteBase(component);
  const nBundles = hxBundleCount(hx);
  // Tube-side volume: the bore over the real tube length (hxTubeLength - the
  // same length the heat-transfer area and the tube friction use). It was
  // 2 x shell height at the tube OD, which put a helical coil (tubes ~11x
  // the bundle height) at a quarter of its inventory and a U-tube one (OD
  // instead of bore) a third over.
  const tubeOD = hx.tubeOD || 0.022;                 // m
  const tubeVolume = hxTubeVolumes(hx, hxTubeBore(hx, tubeOD)).inside / nBundles;
  const tubeTemp = hx.tubeFluid?.temperature || hx.primaryFluid?.temperature || 570;
  const tubePressure = hx.tubeFluid?.pressure || hx.primaryFluid?.pressure || 15e6;
  // Gas-cooled primaries: honor a vapor-phase spec and an NCG fill
  // (initialNcg = tube side, partial pressures in bar)
  // Honor the declared phase INCLUDING two-phase: a once-through boiler
  // initialized liquid-full instead of at its specified quality starts
  // ~8 t heavy and has to boil the excess off through a violent
  // pressure transient before it can reach any operating point.
  const declaredPhase = hx.tubeFluid?.phase ?? hx.primaryFluid?.phase;
  const tubePhase = declaredPhase === 'vapor' ? 'vapor'
    : declaredPhase === 'two-phase' ? 'two-phase' : 'liquid';
  const tubeQuality = tubePhase === 'vapor' ? 1
    : tubePhase === 'two-phase' ? (hx.tubeFluid?.quality ?? hx.primaryFluid?.quality ?? 0.1) : 0;

  return {
    id: hxTubeNodeId(component.id, b),
    label: nBundles > 1
      ? `${component.label || 'HX'} Tube Bundle ${b + 1}`
      : `${component.label || 'HX'} Tube`,
    fluid: plainStart(component.id, hx.tubeFluid ?? hx.primaryFluid, plainLevel(hx.tubeFluid ?? hx.primaryFluid), tubeVolume, hx.initialNcg) ?? createFluidState(
      tubeTemp, tubePressure, tubePhase, tubeQuality, tubeVolume, hx.initialNcg
    ),
    volume: tubeVolume,
    // Tube-side geometry from the actual bundle, not constants. flowArea
    // sets the velocity the convection correlation sees (Re, and h via
    // Nu ~ Re^0.8), so a fixed 2 m² made every bundle - 200 tubes or 5000 -
    // behave identically. Bore is OD minus two wall thicknesses; the wall
    // comes from the tube-side rating the same way the burst model sizes it.
    hydraulicDiameter: hxTubeBore(hx, tubeOD),
    passageLength: hxTubeLength(hx),
    flowArea: (hx.tubeCount / nBundles) * Math.PI * Math.pow(hxTubeBore(hx, tubeOD) / 2, 2),
    height: hx.height,
    elevation,
  };
}

/**
 * Create shell-side flow node for heat exchanger
 */
function createHeatExchangerShellNode(component: PlantComponent): FlowNode {
  const hx = component as any;
  const elevation = absoluteBase(component);
  // Shell side: the shell cylinder less what the tubes displace (was 0.75 x
  // the cylinder). Diameter and length follow the orientation - a
  // horizontal shell's footprint is length x diameter, not diameter x length.
  const shellDiameter = hxShellDiameter(hx);
  const bundleLength = hxBundleHeight(hx);
  const bore = hxTubeBore(hx, hx.tubeOD || 0.022);
  const tubeDisplaced = hxTubeVolumes(hx, bore).displaced;
  const shellVolume = hxShellSideVolume(hx, bore);
  if (!(shellVolume > 0)) {
    throw new Error(
      `[Factory] Heat exchanger '${component.id}': its tubes displace ${tubeDisplaced.toFixed(1)} m3, ` +
      `more than the ${(shellVolume + tubeDisplaced).toFixed(1)} m3 shell around them. ` +
      `Fewer or thinner tubes, or a bigger shell.`);
  }
  const shellTemp = hx.shellFluid?.temperature || hx.secondaryFluid?.temperature || saturationTemperature(5.5e6);
  const shellPressure = hx.shellFluid?.pressure || hx.secondaryFluid?.pressure || 5.5e6;
  const phase = hx.shellFluid?.phase || hx.secondaryFluid?.phase || 'two-phase';
  // ?? not ||: a saturated-liquid shell legitimately has quality 0, and the
  // || chain silently replaced it with the half-steam default on rebuild
  const quality = hx.shellFluid?.quality ?? hx.secondaryFluid?.quality ?? 0.5;
  // Gas-cooled primaries can sit on EITHER side of the bundle. `shellInitialNcg`
  // (partial pressures in bar) fills the shell the same way `initialNcg` fills
  // the tubes, so a helical once-through SG can run helium outside the tubes
  // with water/steam inside them.
  const shellNcg: NcgPartialPressures | undefined = hx.shellInitialNcg;

  // Shell-side geometry from the bundle, not constants. The free-flow area is
  // the shell cross-section minus what the tubes block, and the hydraulic
  // diameter is the standard 4*A_free/P_wetted over the tube bundle plus the
  // shell wall.
  //
  // This matters more than it looks: flowArea sets the velocity the convection
  // correlation sees, and h ~ Re^0.8 ~ v^0.8. A hard-coded 5 m² gave a 1 m
  // exchanger and a 6 m one identical shell-side velocity, so shell-side h did
  // not respond to the bundle at all - which is invisible for a water-side
  // boiler (its h is enormous and the tube side dominates) but decisive for a
  // gas-cooled shell, where helium's h is the limiting resistance.
  const tubeOD = hx.tubeOD || 0.022;
  const tubeCount = hx.tubeCount || 1000;
  const shellArea = Math.PI * Math.pow(shellDiameter / 2, 2);
  // The tubes' average cross-section in a plane across the shell: their
  // displaced volume over the bundle length. A U-tube crosses every plane
  // twice; a helical coil's flattened turns cut it as long ellipses.
  const tubeBlockage = tubeDisplaced / bundleLength;
  // Guard the pathological case of a bundle specified denser than its shell:
  // fail loudly rather than hand the solver a negative or zero flow area.
  if (tubeBlockage >= 0.9 * shellArea) {
    throw new Error(
      `[Factory] Heat exchanger '${component.id}': ${tubeCount} tubes of ${(tubeOD * 1000).toFixed(1)} mm ` +
      `block ${(100 * tubeBlockage / shellArea).toFixed(0)}% of a ${shellDiameter.toFixed(2)} m shell. ` +
      `There is no room for shell-side flow - reduce tubeCount/tubeOD or widen the shell.`
    );
  }
  const shellFlowArea = shellArea - tubeBlockage;
  // tube surface per unit length of bundle, the same way
  const wettedPerimeter = tubeCount * Math.PI * tubeOD * hxTubeLength(hx) / bundleLength + Math.PI * shellDiameter;
  const shellHydraulicDiameter = (4 * shellFlowArea) / wettedPerimeter;

  return {
    id: `${component.id}-shell`,
    label: `${component.label || 'HX'} Shell`,
    fluid: plainStart(component.id, hx.shellFluid ?? hx.secondaryFluid, plainLevel(hx.shellFluid ?? hx.secondaryFluid), shellVolume, shellNcg)
      ?? createFluidState(shellTemp, shellPressure, phase, quality, shellVolume, shellNcg),
    volume: shellVolume,
    hydraulicDiameter: shellHydraulicDiameter,
    flowArea: shellFlowArea,
    height: hx.height,
    elevation,
    // What the shell fluid does at the tubes. A helical coil lies across the
    // flow, so its shell side is a tube bank in crossflow; straight and U
    // tubes run with the flow.
    shellBundle: hx.hxType === 'helical'
      ? (({ tubeOD: d, pitchRatio, faceArea }) =>
          ({ flow: 'cross' as const, tubeOD: d, pitchRatio, faceArea,
             fouling: hx.shellFoulingResistance }))(helicalTubeBank(hx))
      : { flow: 'along' as const, fouling: hx.shellFoulingResistance },
  };
}

/**
 * Charge a connection for the shell-side pressure loss of any helical bundle
 * it feeds or drains.
 *
 * The companion of addHeatExchangerTubeFriction, for the other side of the
 * tubes. A bundle's shell was hydraulically a point: the gas crossed several
 * hundred rows of tubes for nothing, so a bundle of any size cost its
 * circulator the same - none. Row loss over the bank (tubeBankRowLoss-
 * Coefficient), counted on the velocity in the narrowest gap and referred to
 * THIS connection's flow area:
 *
 *     K_add = rows * xi * (A_conn / A_min)^2 / 2
 *
 * halved because the shell's inlet and outlet each carry one. Only a helical
 * bundle is crossed row by row; flow along straight or U tubes is not charged
 * here.
 */
function addHeatExchangerShellBundleLoss(
  flowConnection: { flowArea: number; resistanceCoeff: number },
  connection: Connection,
  plantState: PlantState,
): void {
  for (const endId of [connection.fromComponentId, connection.toComponentId]) {
    const comp = plantState.components.get(endId) as any;
    if (!comp || comp.type !== 'heatExchanger' || comp.hxType !== 'helical') continue;
    const portId = endId === connection.fromComponentId
      ? connection.fromPortId : connection.toPortId;
    if (portId?.includes('-tube')) continue;   // tube-side connections see the tubes
    if (!(flowConnection.flowArea > 0)) continue;

    const bank = helicalTubeBank(comp);
    const areaRatio = flowConnection.flowArea / tubeBankMinFlowArea(bank);
    flowConnection.resistanceCoeff +=
      0.5 * bank.rows * tubeBankRowLossCoefficient(bank.pitchRatio) * areaRatio * areaRatio;
  }
}

/** Tube bore (m): OD minus two wall thicknesses, the wall sized from the
 *  tube-side pressure rating exactly as the burst model sizes it. */
function hxTubeBore(hx: any, tubeOD: number): number {
  const wall = hxTubeWall(hx, tubeOD);
  const bore = tubeOD - 2 * wall;
  if (!(bore > 0)) {
    throw new Error(
      `[Factory] Heat exchanger '${hx.id}': a ${(tubeOD * 1000).toFixed(1)} mm tube rated ` +
      `${hx.tubePressureRating || hx.pressureRating || 100} bar needs ${(wall * 1000).toFixed(1)} mm ` +
      `of wall, leaving no bore. Use a larger tubeOD or a lower tubePressureRating.`
    );
  }
  return bore;
}

/**
 * Length of a coaxial duct's hot inner pipe: the wall-to-wall `length` plus
 * the radius of each vessel it joins, because the hot pipe runs from
 * centerline to centerline (core outlet plenum to SG bundle inlet) while
 * the annulus spans only the gap. An explicit `innerLength` on the
 * component overrides the derivation. A side whose vessel radius cannot be
 * determined contributes nothing - loudly, since that silently reverts that
 * side to the wall-to-wall length.
 */
function crossVesselInnerLength(cvId: string, cv: any, plantState: PlantState): number {
  if (typeof cv.innerLength === 'number' && cv.innerLength > 0) return cv.innerLength;

  // Components on each end of the inner pipe, by the same port-id convention
  // the connection mapper uses (`inner` in the port id).
  let inHalf = 0, outHalf = 0;
  let inSeen = false, outSeen = false;
  for (const conn of plantState.connections) {
    if (conn.toComponentId === cvId && conn.toPortId.includes('inner')) {
      inSeen = true;
      inHalf = Math.max(inHalf, enclosingVesselHalfWidth(conn.fromComponentId, plantState, cvId, 'inlet'));
    }
    if (conn.fromComponentId === cvId && conn.fromPortId.includes('inner')) {
      outSeen = true;
      outHalf = Math.max(outHalf, enclosingVesselHalfWidth(conn.toComponentId, plantState, cvId, 'outlet'));
    }
  }
  if (!inSeen || !outSeen) {
    console.warn(`[Factory] CrossVessel ${cvId}: inner pipe has ${inSeen ? '' : 'NO inlet '}${!inSeen && !outSeen ? 'and ' : ''}${outSeen ? '' : 'NO outlet '}connection - ` +
      `hot-duct length falls back to the wall-to-wall ${cv.length} m on that side`);
  }
  return cv.length + inHalf + outHalf;
}

/**
 * Half the lateral extent of the vessel a duct end lands in. A core barrel
 * sits inside its reactor vessel, so the duct crosses the VESSEL's radius,
 * not the barrel's. Returns 0 with a loud warning when no diameter/width is
 * known for the component.
 */
function enclosingVesselHalfWidth(compId: string, plantState: PlantState, cvId: string, side: string): number {
  let comp = plantState.components.get(compId) as any;
  if (!comp) return 0;
  if (comp.type === 'coreBarrel' && comp.containedBy) {
    comp = (plantState.components.get(comp.containedBy) as any) ?? comp;
  }
  const extent = comp.innerDiameter ?? comp.diameter ?? comp.width;
  if (typeof extent === 'number' && extent > 0) return extent / 2;
  console.warn(`[Factory] CrossVessel ${cvId}: cannot derive the ${side}-side vessel radius from '${comp.id}' ` +
    `(type ${comp.type}, no innerDiameter/diameter/width) - hot duct not extended on that side`);
  return 0;
}

/**
 * Create annulus flow node for cross-vessel (like HX shell)
 */
function createCrossVesselAnnulusNode(component: PlantComponent): FlowNode {
  const cv = component as any;
  const elevation = absoluteBase(component);

  // Calculate annulus volume
  const innerRadius = cv.innerDiameter / 2;
  const outerRadius = cv.outerDiameter / 2;
  const innerOuterRadius = innerRadius + cv.innerWallThickness;
  const outerInnerRadius = outerRadius - cv.wallThickness;
  const annulusVolume = cv.annulusVolume ||
    Math.PI * cv.length * (outerInnerRadius * outerInnerRadius - innerOuterRadius * innerOuterRadius);

  // Annulus fluid - cold primary coolant
  const annulusTemp = cv.annulusFluid?.temperature || 565; // ~292°C typical cold leg
  const annulusPressure = cv.annulusFluid?.pressure || cv.fluid?.pressure || 155e5;

  // Hydraulic diameter of annulus: D_h = D_outer - D_inner (for annular flow)
  const hydraulicDiameter = 2 * (outerInnerRadius - innerOuterRadius);
  const flowArea = Math.PI * (outerInnerRadius * outerInnerRadius - innerOuterRadius * innerOuterRadius);

  // See the inner-pipe case: a coaxial gas duct puts cold return gas in the
  // annulus, so this side needs the same vapor/NCG support.
  const annulusPhase = cv.annulusFluid?.phase === 'vapor' ? 'vapor' : 'liquid';
  const annulusNcg: NcgPartialPressures | undefined = cv.annulusInitialNcg;

  return {
    id: `${component.id}-annulus`,
    label: `${component.label || 'Cross-Vessel'} Annulus`,
    fluid: createFluidState(annulusTemp, annulusPressure, annulusPhase,
      annulusPhase === 'vapor' ? 1 : 0, annulusVolume, annulusNcg),
    volume: annulusVolume,
    hydraulicDiameter,
    flowArea,
    passageLength: cv.length,
    height: 0,  // Horizontal, well-mixed
    elevation,
  };
}

/**
 * A turbine's extraction ports in falling pressure order: the order steam
 * meets them, and the order of the stage chain.
 */
function turbineStages(component: PlantComponent | undefined): Array<{ id: string; pressure: number }> {
  const ports = ((component as any)?.extractionPorts ?? []) as Array<{ id: string; pressure: number }>;
  return [...ports].sort((a, b) => b.pressure - a.pressure);
}

/** The stage the header enters, if the machine has extraction ports. */
function turbineFirstStage(component: PlantComponent | undefined): { id: string; pressure: number } | undefined {
  return turbineStages(component)[0];
}

/**
 * Create the stage (extraction) flow nodes of a turbine with extraction
 * ports. Each is a stage of the machine: the header enters the highest-
 * pressure one, each discharges through a fixed nozzle row into the next
 * (fitTurbineStageNozzles) and the last into the exhaust node, and a bleed
 * line leaves its stage sideways at the stage's outlet state. The node's
 * pressure is the interstage pressure the nozzle row downstream of it sets,
 * so it follows the flow as a real extraction pressure does; `pressure` on
 * the port is the DESIGN value the nozzle is sized at.
 */
function createTurbineExtractionNodes(component: PlantComponent): FlowNode[] {
  const turbine = component as any;
  const extractionPorts = turbineStages(component);
  const elevation = absoluteBase(component);

  const nodes: FlowNode[] = [];

  for (const extraction of extractionPorts) {
    const extPressure = extraction.pressure;
    // Seeded as saturated vapour at the design interstage pressure; the
    // expansion operator lands it at the stage's actual outlet state.
    const extTemp = saturationTemperature(extPressure);
    // Volume: the stage's steam inventory. A casing holds of order a
    // second of rated flow between its nozzle rows, so size for one second
    // at the stage's design density - the node then turns its inventory
    // over well above the solver's step instead of pinning it. A machine
    // with no rated flow keeps the 2 m3 the side-branch extraction node
    // used to have.
    const volume = turbine.ratedSteamFlow > 0
      ? turbine.ratedSteamFlow / Water.saturatedVaporDensity(extTemp)
      : 2;

    nodes.push({
      id: `${component.id}-${extraction.id}`,
      label: `${component.label || 'Turbine'} ${extraction.id}`,
      fluid: createFluidState(extTemp, extPressure, 'vapor', 0, volume),
      volume,
      hydraulicDiameter: 0.2,
      flowArea: 0.05,
      height: 0,  // Extraction ports are well-mixed
      elevation,
      // Store extraction pressure for rate operator reference
      extractionPressure: extPressure,
      parentTurbineId: component.id,
    });
  }

  return nodes;
}

/**
 * Chain a turbine's stage nodes into its steam path.
 *
 * A machine with extraction ports is a cascade: the header enters the
 * highest-pressure extraction node (the turbine's `inlet` port maps there),
 * each stage discharges through a fixed nozzle row into the next, and the
 * last into the machine's exhaust node. A bleed line leaves its stage node
 * sideways, drawn from the turbine's extraction port, carrying that stage's
 * outlet state - which is what an extraction is. (Until 2026-09-10 the
 * extraction nodes hung off the header as side branches: the plant had to
 * wire a second line from the header into the turbine's extraction port,
 * and the bleed's state came from a work credit on that side stream.)
 *
 * The nozzle row leaving a stage is a choked area sized so the DESIGN
 * through-flow (rated steam flow less the bleeds taken at and above that
 * stage, read from the initial flow rates on its extraction lines) passes at
 * the stage's design state. Stodola's cone law then makes the interstage
 * pressure follow the flow, which is how extraction pressures droop at part
 * load. The same discharge coefficient the choke model applies is used, so
 * the nozzle passes exactly its design flow at its design state.
 */
function fitTurbineStageNozzles(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    if (component.type !== 'turbine-generator') continue;
    const stages = turbineStages(component);
    if (stages.length === 0) continue;
    const turbine = component as any;
    const rated = turbine.ratedSteamFlow;
    if (!(rated > 0)) {
      throw new Error(
        `[Factory] Turbine '${id}' has extraction ports but no ratedSteamFlow - ` +
        `its stage nozzles are sized from the rated flow`
      );
    }
    // Design bleed leaving a stage: the initial flow on the plant lines at its port
    const bleedAt = (portId: string): number => plantState.connections
      .filter(c => (c.fromComponentId === id && c.fromPortId.endsWith(portId)) ||
                   (c.toComponentId === id && c.toPortId.endsWith(portId)))
      .reduce((sum, c) => sum + Math.abs((c as any).initialFlowRate ?? 0), 0);
    const stageLength = (turbine.width || 10) / (stages.length + 1);

    let through = rated;
    for (let k = 0; k < stages.length; k++) {
      const stageId = `${id}-${stages[k].id}`;
      const stageNode = state.flowNodes.get(stageId);
      if (!stageNode) throw new Error(`[Factory] Turbine '${id}': stage node '${stageId}' missing`);
      through -= bleedAt(stages[k].id);
      if (!(through > 0)) {
        throw new Error(
          `[Factory] Turbine '${id}': the bleeds taken at and above '${stages[k].id}' ` +
          `(${(rated - through).toFixed(1)} kg/s) exceed the rated steam flow ${rated} kg/s`
        );
      }
      const nextPort = k + 1 < stages.length ? stages[k + 1].id : 'outlet';
      // Choked area for the design through-flow at the stage's seeded state
      const rho = stageNode.fluid.mass / stageNode.volume;
      const { G } = streamCriticalFlow(
        stageNode, { wLiquid: 0, wMixture: 0, wVapor: 1, rho }, stageNode.fluid.pressure);
      const area = through / (NOZZLE_DISCHARGE_COEFF * G);
      if (!isFinite(area) || !(area > 0)) {
        throw new Error(`[Factory] Turbine '${id}': stage nozzle after '${stages[k].id}' sized to ${area} m2`);
      }
      const flowConnection = createFlowConnectionFromPlantConnection({
        fromComponentId: id, fromPortId: stages[k].id,
        toComponentId: id, toPortId: nextPort,
        flowArea: area, length: stageLength, resistanceCoeff: 1,
        fromElevation: 0, toElevation: 0,
        initialFlowRate: through, initialFlowPhase: 'vapor',
      } as unknown as Connection, plantState, state);
      if (!flowConnection) throw new Error(`[Factory] Turbine '${id}': could not build the stage nozzle after '${stages[k].id}'`);
      flowConnection.id = `flow-${stageId}-${nextPort === 'outlet' ? id : `${id}-${nextPort}`}`;
      state.flowConnections.push(flowConnection);
      console.log(`[Factory] Turbine ${id}: stage '${stages[k].id}' at ${(stages[k].pressure / 1e5).toFixed(1)} bar, ` +
        `${stageNode.volume.toFixed(1)} m3, nozzle ${area.toFixed(4)} m2 for ${through.toFixed(1)} kg/s -> ${nextPort}`);
    }
  }
}

/**
 * Rate each turbine stage: freeze its DESIGN-POINT isentropic enthalpy drop,
 * and give it the BLADE GEOMETRY the blade-speed ratio is computed from.
 *
 * A stage sits at its optimum blade-speed ratio when it is taking its design
 * drop at rated speed, so that drop is what a stage's blading is sized for -
 * and it is the one thing the running state cannot supply, because by the
 * time anything is off design the design point is gone.
 *
 * THE GEOMETRY (turbine-efficiency.ts). Three numbers are stamped on every
 * node of the stage chain: the rated rotational speed (120 f / poles, from
 * the plant's grid frequency and the machine's pole count - never a free
 * parameter, because a synchronous generator cannot turn at any other
 * speed), the stage's own optimum blade-speed ratio (from its degree of
 * reaction), and its mean blade diameter.
 *
 * The diameter is the only one the user can really choose, and a machine
 * that does not choose gets the diameter that puts each stage at its own
 * optimum on its design drop. That is deliberate and is what keeps this
 * change reviewable: substituting that diameter back into the blade-speed
 * ratio cancels the diameter, the rpm and nu_opt identically and leaves
 * r = speed * sqrt(dh_design/dh_s), the expression the model used before any
 * geometry existed. A machine that DOES declare a diameter declares a
 * constant-diameter rotor, and every stage whose duty does not suit that
 * diameter is then priced off its optimum - at the design point too.
 *
 * WHERE THE DESIGN POINT COMES FROM. Not from the component's `inletFluid` /
 * `outletFluid`: those are the CASING's live state, written back by a
 * mode-switch resume, and in several presets they hold exhaust conditions
 * (the Xe-100 turbine's `inletFluid` is 0.09 bar at 315 K). What is reliable
 * is the plant the user drew: at the first simulation build, every node is
 * seeded at the design condition the plant was designed around. So the
 * design point is read off the machine's own neighbours - the highest-
 * pressure node outside the machine that feeds its first stage (the steam
 * header, through its stop and governor valves) and the lowest-pressure node
 * outside it that its exhaust discharges into (the exhaust trunk, and
 * through it the condenser) - with the design interstage pressures taken
 * from the extraction ports the nozzle rows were sized at.
 *
 * The march uses the machine's PEAK efficiency, i.e. exactly the flat-eta
 * model that preceded this, which is what makes the design point reproduce
 * the old behaviour to the last digit: with dry steam the wetness factor is
 * 1, the design chain and the live chain coincide, every stage comes out at
 * a blade-speed ratio of exactly 1, and its factor is exactly 1 too.
 *
 * The drops are stored on the COMPONENT (`designStageDrops`), so later
 * builds - a resume from a tripped plant, a rewind - reuse the frozen
 * numbers instead of re-rating the machine against its own transient. The
 * geometry is NOT frozen onto the component: it is either stated by the user
 * or a pure function of the frozen drops, so there is nothing to drift.
 */
function stampTurbineStageDesign(plantState: PlantState, state: SimulationState): void {
  const frequency = plantState.electrical?.gridFrequency ?? DEFAULT_GRID_FREQUENCY_HZ;
  for (const [id, component] of plantState.components) {
    if (component.type !== 'turbine-generator') continue;
    const exhaust = state.flowNodes.get(id);
    if (!exhaust || !exhaust.steamTurbine) continue;
    const turbine = component as any;

    // The stage chain: the extraction stages in falling design-pressure
    // order, then the exhaust stage. Same chain expandTurbines walks.
    const chain: FlowNode[] = [];
    for (const stage of turbineStages(component)) {
      const node = state.flowNodes.get(`${id}-${stage.id}`);
      if (!node) throw new Error(`[Factory] Turbine '${id}': stage node for '${stage.id}' missing`);
      chain.push(node);
    }
    chain.push(exhaust);
    const inMachine = new Set(chain.map(n => n.id));

    const peak = exhaust.isentropicEfficiency ?? TURBINE_ISENTROPIC_EFFICIENCY;
    if (!(peak > 0 && peak <= 1)) {
      throw new Error(
        `[Factory] Turbine '${id}': isentropic efficiency ${peak} is not a fraction between 0 ` +
        `and 1. It is the machine's design-point PEAK efficiency; a value above 1 would have ` +
        `the blading take more than the available enthalpy drop.`
      );
    }

    // The GEOMETRY the stage's blade-speed ratio is measured with. The rated
    // speed and the optimum ratio are the machine's whatever its design point
    // turns out to be; only the default diameter needs the design drops.
    const poles = turbine.generatorPoles ?? DEFAULT_GENERATOR_POLES;
    const reaction = turbine.degreeOfReaction ?? DEFAULT_DEGREE_OF_REACTION;
    const declaredRows = turbine.bladeRows as number | undefined;
    let ratedRpm: number;
    try {
      ratedRpm = synchronousRpm(frequency, poles);
      // Validate the reaction (and the row count, if stated) here, where the
      // component's name is still in hand - the per-stage call below cannot
      // say whose blading it is
      optimumBladeSpeedRatio(reaction, declaredRows ?? 1);
    } catch (e) {
      // Re-thrown naming the component: the message from turbine-efficiency.ts
      // knows the number but not whose it is, and a plant with a dozen
      // machines needs to be told which one to go and fix.
      throw new Error(
        `[Factory] Turbine '${id}' (${component.label || 'unlabelled'}): ${(e as Error).message}`
      );
    }
    const declaredDiameter = turbine.bladeDiameter as number | undefined;
    if (declaredDiameter !== undefined && !(declaredDiameter > 0)) {
      throw new Error(
        `[Factory] Turbine '${id}' (${component.label || 'unlabelled'}): mean blade diameter ` +
        `${declaredDiameter} m is not a diameter. Remove the property to have each stage sized ` +
        `for its own optimum blade-speed ratio, or give a positive diameter.`
      );
    }

    /**
     * Hand the chain its design drops and the geometry derived from them.
     * A stage with no design drop (an extraction port set outside the
     * machine's design pressure range, which the plant accepts as inert) can
     * have no OPTIMUM diameter, so it is left without geometry unless the
     * machine declares one - and the expansion says so loudly if such a stage
     * ever turns out to be expanding for real.
     */
    const stampChain = (drops: number[]): void => {
      chain.forEach((node, k) => {
        node.designStageDrop = drops[k];
        node.ratedRpm = ratedRpm;
        // How many rows of real blading this modelled stage stands for - the
        // machine's own figure, or as many as it takes to keep the blade
        // speed down to something blading is built for (defaultBladeRows).
        // A stage with no design duty cannot have one derived, and gets one
        // row; it has no optimum diameter either, so nothing hangs on it.
        const rows = declaredRows ?? (drops[k] > 0 ? defaultBladeRows(drops[k], reaction) : 1);
        node.bladeRows = rows;
        node.optimumBladeSpeedRatio = optimumBladeSpeedRatio(reaction, rows);
        node.bladeDiameter = declaredDiameter ?? (drops[k] > 0
          ? optimumBladeDiameter(drops[k], ratedRpm, reaction, rows)
          : undefined);
      });
    };

    // Reuse the frozen design point when the machine still has the same
    // number of stages; a changed stage count means a different machine.
    const frozen = turbine.designStageDrops as number[] | undefined;
    if (Array.isArray(frozen) && frozen.length === chain.length) {
      stampChain(frozen);
      continue;
    }

    // The machine's design inlet and exhaust: its own neighbours, outside it
    const neighbours = (nodeId: string): Array<{ node: FlowNode; conn: FlowConnection }> => {
      const out: Array<{ node: FlowNode; conn: FlowConnection }> = [];
      for (const conn of state.flowConnections) {
        const other = conn.fromNodeId === nodeId ? conn.toNodeId
          : conn.toNodeId === nodeId ? conn.fromNodeId : undefined;
        if (other === undefined || inMachine.has(other)) continue;
        const node = state.flowNodes.get(other);
        if (node) out.push({ node, conn });
      }
      return out;
    };
    type Neighbour = { node: FlowNode; conn: FlowConnection } | undefined;
    const header: Neighbour = neighbours(chain[0].id)
      .reduce<Neighbour>((best, n) =>
        !best || n.node.fluid.pressure > best.node.fluid.pressure ? n : best, undefined);
    const sink: Neighbour = neighbours(exhaust.id)
      .reduce<Neighbour>((best, n) =>
        !best || n.node.fluid.pressure < best.node.fluid.pressure ? n : best, undefined);
    if (!header || !sink) {
      // A machine with nothing on its inlet or nothing on its exhaust has no
      // design steam path at all. It cannot run either, so leaving the drops
      // unstamped is not hiding anything - the expansion never reaches it
      // (it needs flow in AND a sink), and if it ever did it would say so.
      console.log(`[Factory] Turbine ${id}: no ${header ? 'exhaust' : 'inlet'} line, ` +
        `so no design point for its stage efficiency curve`);
      // The geometry still goes on, because a DECLARED diameter does not need
      // a design point - a machine whose rotor the user sized is fully
      // described even with nothing piped to it. One with no declared
      // diameter gets none, as above.
      stampChain(chain.map(() => 0));
      continue;
    }

    // The design inlet ENTHALPY is what that line actually carries, not the
    // donor's bulk: a U-tube SG shell at the design point is a two-phase
    // node whose bulk energy is nearly all water, and the turbine is fed its
    // vapour space. The running expansion prices its inlet the same way
    // (connectionDrawEnthalpy), so the design point and the live point can
    // never disagree about what the header delivers.
    const P_header = header.node.fluid.pressure;
    const supply = connectionDrawStream(header.node, header.conn);
    const h_header = supply.h;
    if (!(h_header > 0) || !(P_header > 0)) {
      throw new Error(
        `[Factory] Turbine '${id}': its steam supply '${header.node.id}' is seeded at ` +
        `${P_header} Pa / ${h_header} J/kg, which is not a state the machine's design ` +
        `expansion can start from.`
      );
    }

    // March the design pressure chain. A stage whose design pressure is not
    // below what reaches it (an extraction port set above the header, which
    // the plant accepts as inert) takes no design drop, and gets 0: it has
    // no design blade-speed ratio, and the expansion will say so if such a
    // stage ever turns out to be expanding for real.
    const drops: number[] = [];
    let designState = supply;
    for (let k = 0; k < chain.length; k++) {
      const P = k === chain.length - 1 ? sink.node.fluid.pressure : (chain[k].extractionPressure ?? 0);
      if (!(P > 0) || P >= designState.P) { drops.push(0); continue; }
      drops.push(streamIsentropicDrop(designState, P));
      designState = expandStream(designState, P, peak).outlet;
    }

    turbine.designStageDrops = drops;
    stampChain(drops);
    console.log(`[Factory] Turbine ${id}: design point ${(P_header / 1e5).toFixed(1)} bar / ` +
      `${(h_header / 1e3).toFixed(0)} kJ/kg -> ${(sink.node.fluid.pressure / 1e5).toFixed(3)} bar, peak eta ${peak}, ` +
      `stage isentropic drops ${drops.map(d => (d / 1e3).toFixed(1)).join(', ')} kJ/kg`);
    // The blading, and what the design point makes of it: the blade-speed
    // ratio each stage actually sits at when it is taking its design drop at
    // rated speed. nu/nu_opt is 1 for every stage of a machine with no
    // declared diameter (its blading is sized for exactly that), and is the
    // price a declared constant-diameter rotor pays, visible at build time
    // rather than only in the power reading.
    console.log(`[Factory] Turbine ${id}: ${reaction === 0 ? 'impulse' : `${(100 * reaction).toFixed(0)}% reaction`} ` +
      `blading, ${poles}-pole generator on ${frequency} Hz = ${ratedRpm.toFixed(0)} rpm; ` +
      `design stages ` + chain.map((node, k) => {
        if (node.bladeDiameter === undefined || !(drops[k] > 0)) return 'none';
        const u = bladeSpeed(node.bladeDiameter, ratedRpm, 1);
        return `${node.bladeRows} rows, D ${node.bladeDiameter.toFixed(2)} m, u ${u.toFixed(0)} m/s, ` +
          `u/c ${(u / Math.sqrt(2 * drops[k])).toFixed(3)} of ${node.optimumBladeSpeedRatio!.toFixed(3)} ` +
          `(${(100 * bladeSpeedFactor(u, drops[k], node.optimumBladeSpeedRatio!)).toFixed(1)}% of peak)`;
      }).join(' | '));
  }
}

/**
 * Give each line into a gas turbine its share of the blading as a resistance.
 *
 * A turbine is a row of nozzles behind another, and Stodola's cone law is what
 * such a row passes: mdot = C sqrt(P1 rho1 (1 - (P2/P1)^2)). C is geometry. It
 * is what makes a closed cycle's pressure ratio an outcome: the compressor
 * pushes, the turbine resists, and the loop settles where the two agree.
 *
 * C comes from the rated flow at the machine's design pressures, read off its
 * neighbours as the stage drops are, and is frozen on the component with them.
 * A machine fed by several lines splits it between them by their bore.
 */
function stampGasTurbineCones(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    if (component.type !== 'turbine-generator' || component.turbineType !== 'gas') continue;
    if (turbineStages(component).length > 0) {
      throw new Error(`[Factory] Gas turbine '${id}' has extraction ports. Only a steam turbine can be bled.`);
    }
    const inlets = state.flowConnections.filter(c => c.toNodeId === id);
    const outlets = state.flowConnections.filter(c => c.fromNodeId === id);
    if (inlets.length === 0 || outlets.length === 0) continue;   // piped to nothing: it cannot run
    if (!(component.designConeConstant! > 0)) {
      if (!(component.ratedSteamFlow > 0)) {
        throw new Error(`[Factory] Gas turbine '${id}' has no rated flow to size its blading for.`);
      }
      const from = inlets.map(c => state.flowNodes.get(c.fromNodeId)!)
        .reduce((a, b) => b.fluid.pressure > a.fluid.pressure ? b : a);
      const P2 = Math.min(...outlets.map(c => state.flowNodes.get(c.toNodeId)!.fluid.pressure));
      const P1 = from.fluid.pressure;
      const rho1 = (from.fluid.mass + (from.fluid.ncg ? ncgTotalMass(from.fluid.ncg) : 0)) / from.volume;
      if (!(P1 > P2)) {
        throw new Error(`[Factory] Gas turbine '${id}' is built with ${(P1 / 1e5).toFixed(1)} bar at its inlet and ` +
          `${(P2 / 1e5).toFixed(1)} bar at its exhaust, and its blading is sized for what stands between them.`);
      }
      component.designConeConstant = component.ratedSteamFlow / Math.sqrt(P1 * rho1 * (1 - (P2 / P1) ** 2));
    }
    const area = inlets.reduce((s, c) => s + c.flowArea, 0);
    for (const c of inlets) c.coneConstant = component.designConeConstant! * c.flowArea / area;
    const node = state.flowNodes.get(id)!;
    if (component.bypassValveId && plantState.electrical?.enabled) {
      if (!state.components.valves.has(component.bypassValveId)) {
        throw new Error(`[Factory] Gas turbine '${id}': its bypass valve '${component.bypassValveId}' is not a ` +
          `valve in this plant that can be opened and shut.`);
      }
      node.bypassValveId = component.bypassValveId;
    }
  }
}

/**
 * Tube-side flow node a heat-exchanger tube port opens into. Multi-bundle
 * exchangers suffix their tube ports with `-b{n}`; an unsuffixed port is the
 * first bundle, which is also every single-bundle exchanger's only node.
 */
function hxTubePortNodeId(component: PlantComponent, portId: string): string {
  const count = hxBundleCount(component as any);
  const b = hxBundleIndexFromPortId(portId);
  if (b >= count) {
    throw new Error(
      `[Factory] Heat exchanger '${component.id}': port '${portId}' names tube bundle ` +
      `${b + 1}, but the exchanger only has ${count}. The connection was made against a ` +
      `different bundle count - re-place the connection or restore the bundle count.`
    );
  }
  return hxTubeNodeId(component.id, b);
}

/** Form loss (K) of a line that states none: a nozzle in, a nozzle out, and the
 *  elbows and tees it does not list. See resistanceCoeff below. */
export const DEFAULT_FORM_LOSS = 5;

/**
 * The flow node a line opens into where it meets `portId` of a component,
 * `localElevation` above the component's base. Most components are one node
 * under their own id; the rest say which of theirs by the port.
 */
/** Level boundaries of a core's gas, m above its floor (one level: its ends). */
function coreCuts(component: PlantComponent): number[] {
  const c = component as { id: string; height?: number; coreBottomElevation?: number };
  const grid = coreGrid(component as any);
  const height = c.height ?? 0;
  return grid.single ? [0, height]
    : coreLevelCuts(c.id, grid, height, c.coreBottomElevation ?? 0.5, coreCylinder(component).activeHeight);
}

/**
 * The temperatures a nodalized gas-cooled core starts at, from the plant's own
 * drawing: the lines into the core say where the gas enters and how warm, the
 * core's stated temperature is what it leaves at, and the lines out say where.
 * Undefined (the core starts at one temperature) for a single node, a core that
 * boils (or a bed of pebbles with liquid in it), one that starts shut down (no power to warm the gas), and one
 * with no through-flow between two levels.
 */
function nodalizedCoreStart(
  component: PlantComponent, grid: CoreGrid, plantState: PlantState,
): CoreStartProfile | undefined {
  const outlet = component.fluid?.temperature;
  const phase = component.fluid?.phase;
  const warmed = phase === 'vapor' || (phase === 'liquid' && (component as any).fuelForm !== 'pebbles');
  if (grid.single || !warmed || outlet === undefined || startsShutDown(component as any)) return undefined;
  const level = (portId: string, z: number | undefined) =>
    grid.gasNodeIds.indexOf(coreBarrelPortNodeId(component, portId, grid, coreCuts(component), z));
  let from: { level: number; T: number } | undefined;
  for (const c of plantState.connections) {
    if (c.toComponentId !== component.id) continue;
    const T = plantState.components.get(c.fromComponentId)?.fluid?.temperature;
    if (T !== undefined) from ??= { level: level(c.toPortId, c.toElevation), T };
  }
  const to = plantState.connections.find(c => c.fromComponentId === component.id);
  if (!from || !to) return undefined;
  const toLevel = level(to.fromPortId, to.fromElevation);
  if (toLevel === from.level) return undefined;
  return coreStartProfile(grid, from.T, outlet, from.level, toLevel);
}

/** Whether the lines into a core open below those out of it. */
function coreFlowsUp(component: PlantComponent, grid: CoreGrid, plantState: PlantState): boolean {
  const level = (portId: string, z: number | undefined) =>
    grid.gasNodeIds.indexOf(coreBarrelPortNodeId(component, portId, grid, coreCuts(component), z));
  const into = plantState.connections.find(c => c.toComponentId === component.id);
  const out = plantState.connections.find(c => c.fromComponentId === component.id);
  return !!into && !!out && level(into.toPortId, into.toElevation) < level(out.fromPortId, out.fromElevation);
}

function portNodeId(
  plantState: PlantState, componentId: string, portId: string, localElevation: number | undefined,
): string {
  const component = plantState.components.get(componentId);
  switch (component?.type) {
    // Tube ports of a multi-bundle exchanger carry a `-b{n}` suffix naming
    // which bundle they open into.
    case 'heatExchanger':
      if (portId.includes('tube')) return hxTubePortNodeId(component, portId);
      return portId.includes('shell') ? `${componentId}-shell` : componentId;

    // A building divided by floors answers at the ROOM the line reaches, found
    // from the connection's own elevation. An undivided building keeps its
    // bare id.
    case 'building':
      return buildingRoomNodeIdAt(component, localElevation);

    // Steam path vs pumped fluid. Construction names the ports
    // `${id}-pump-suction` / `${id}-pump-discharge` (water) and
    // `${id}-steam-inlet` / `${id}-steam-exhaust` (steam); match on the suffix
    // so a component id containing 'pump' doesn't misroute steam.
    case 'turbine-driven-pump':
      return portId.endsWith('pump-suction') || portId.endsWith('pump-discharge')
        ? `${componentId}-pump` : componentId;

    // A nodalized core barrel: a port opens into the level at its height (the
    // bottom one is the core node itself - see coreBarrelPortNodeId on what
    // that assumes about flow direction).
    case 'coreBarrel':
      return coreBarrelPortNodeId(component, portId, coreGrid(component as any),
        coreCuts(component), localElevation);

    case 'iceCondenser':
      return iceLevelNodeId(componentId, iceCondenserPortKind(componentId, portId) === 'outlet' ? ICE_LEVELS - 1 : 0);

    case 'crossVessel':
      return portId.includes('inner') ? `${componentId}-inner`
        : portId.includes('annulus') ? `${componentId}-annulus` : componentId;

    // Port ids come in two formats - presets use bare names ('inlet',
    // 'extraction-1') while construction-built plants prefix the component id
    // ('turbine-1-inlet') - and matching only the bare form is how every
    // construction-built turbine's exhaust and extraction lines used to
    // silently map to nonexistent flow nodes. The outlet opens into the
    // machine's own (exhaust) node; each extraction port has its own flow node
    // named `${componentId}-extraction-N`, and the INLET opens into the
    // highest-pressure one of those - the first stage of the chain
    // fitTurbineStageNozzles builds - or into the exhaust node of a machine
    // with no extraction ports (see createTurbineExtractionNodes).
    case 'turbine-generator': {
      if (portId === 'outlet' || portId.endsWith('-outlet')) return componentId;
      if (portId === 'inlet' || portId.endsWith('-inlet')) {
        const first = turbineFirstStage(component);
        return first ? `${componentId}-${first.id}` : componentId;
      }
      const extraction = portId.match(/extraction-\d+$/);
      if (extraction) return `${componentId}-${extraction[0]}`;
      throw new Error(
        `[Factory] Turbine '${componentId}': cannot map port '${portId}' to a flow node. ` +
        `Expected inlet, outlet, or extraction-N.`
      );
    }
    default:
      return componentId;
  }
}

/**
 * m3 - what the node behind a port holds, as the simulation would build it;
 * Infinity for one that never changes (the outside air). For the rule that
 * decides which runs need a pipe (construction/pipe-rules.ts), which has to
 * compare a run with the node it will really meet.
 *
 * The component is built with what it stands in and what takes up room inside
 * it (tankContents, a vessel's core), and no lines.
 */
export function portNodeVolume(
  plantState: PlantState, componentId: string, portId: string, localElevation: number | undefined,
): number {
  const all = plantState.components;
  const family = new Set<string>();
  for (let id: string | undefined = componentId; id && all.has(id) && !family.has(id); id = all.get(id)!.containedBy) family.add(id);
  for (let before = 0; before < family.size;) {
    before = family.size;
    for (const [id, c] of all) {
      if (c.type !== 'coreBarrel' && c.type !== 'heatExchanger' && c.type !== 'separator' && c.type !== 'jetPump' && c.type !== 'iceCondenser') continue;
      const holder = c.containedBy;
      if (holder && family.has(holder) && (all.get(holder)!.type === 'building') === (c.type === 'iceCondenser')) family.add(id);
    }
  }
  // A build draws the strength of its walls; this one must not shift the
  // draws of the plant that is really built next
  const random = simulationRandom;
  simulationRandom = createSeededRandom(0);
  try {
    // Copies: a build stamps its node ids on the components, and one still
    // waiting for its fitters has a size all the same
    const components = new Map([...family].map(id =>
      [id, { ...all.get(id)!, underConstruction: undefined } as unknown as PlantComponent]));
    const part: PlantState = { ...plantState, components, connections: [] };
    const nodeId = portNodeId(part, componentId, portId, localElevation);
    const node = createSimulationFromPlant(part).flowNodes.get(nodeId);
    if (!node) throw new Error(`[Factory] '${componentId}': port '${portId}' opens into '${nodeId}', which does not exist.`);
    return node.isBoundary ? Infinity : node.volume;
  } finally {
    simulationRandom = random;
  }
}

/**
 * Charge a connection for the tube-side friction of any heat exchanger it
 * feeds or drains.
 *
 * The hydraulic model carries resistance on CONNECTIONS and not on nodes, and
 * `length` feeds inertia rather than friction. So a heat exchanger's tubing
 * contributed nothing at all: a bundle was hydraulically a point, and its
 * pressure drop was whatever K the plant author happened to type on the pipes
 * either side. That matters beyond the loop's operating point, because tube
 * friction is what stops two parallel bundles from swapping flow.
 *
 * The bundle is declared as a friction PASSAGE (pipe-friction.ts) rather than
 * converted into a K, which is what lets it be charged at the tubes' own
 * Reynolds number: half of it on each of the inlet and outlet connections,
 * so the pair carries it exactly once.
 *
 * WHY NOT A K. The previous version did derive the geometry correctly -
 *     K_add = f (L/d) (A_conn / A_tubes)^2 / 2
 * referred to the connection's area - but wrote f = 0.02 and argued that a
 * constant was acceptable because the velocity "swings by two orders of
 * magnitude between the liquid end of a boiler tube and the steam end
 * anyway". A quantity that varies over two orders of magnitude is exactly
 * what a constant cannot stand in for: f = 0.02 is the smooth-tube value
 * around Re = 1e5, and at the bottom of that swing the real factor is two to
 * three times larger. The area ratio disappears with it, because working in
 * mass flow makes each passage read its own area.
 *
 * Tubing is DRAWN, not welded pipe, so it gets the smoother roughness: at a
 * 19 mm bore that is eps/D = 8e-5 rather than 2.3e-3, which is most of a
 * factor of two in the fully-rough plateau.
 *
 * WHAT IS STILL APPROXIMATE, unchanged from the K version: the bundle's
 * friction is priced at the DENSITY AND VISCOSITY OF THE CONNECTION'S DRAW,
 * not at the state inside the tubes, because resistance lives on connections
 * and a connection only knows its own end. In a once-through boiler those
 * differ by a lot along the tube - which is the same objection the old
 * comment raised against tracking velocity, and it is now the only part of it
 * still standing. Charging half the bundle to each end at least means the
 * feed end is priced as water and the steam end as steam, so the pair
 * straddles the truth instead of both sitting at one end of it. Pricing it
 * properly needs the bundle's own axial march to publish a friction integral,
 * which the OTSG partition could do (it already has the profile) and is a
 * separate piece of work.
 */
function addHeatExchangerTubeFriction(
  flowConnection: { flowArea: number; frictionPassages?: FrictionPassage[] },
  connection: Connection,
  plantState: PlantState,
): void {
  for (const endId of [connection.fromComponentId, connection.toComponentId]) {
    const comp = plantState.components.get(endId) as any;
    if (!comp || comp.type !== 'heatExchanger') continue;
    // Shell-side connections see the shell, not the tubes.
    const portId = endId === connection.fromComponentId
      ? connection.fromPortId : connection.toPortId;
    if (!portId?.includes('-tube')) continue;

    const nBundles = hxBundleCount(comp);
    const tubeOD = comp.tubeOD || 0.022;
    // Wall is not modelled per tube; 12% of OD is the usual thin-wall ratio
    // for boiler tubing at these pressures.
    const tubeID = hxTubeInnerDiameter(tubeOD);
    const tubeLength = hxTubeLength(comp);
    const tubesPerBundle = Math.max(1, (comp.tubeCount || 1000) / nBundles);
    const aTubes = tubesPerBundle * Math.PI * tubeID * tubeID / 4;
    if (!(aTubes > 0) || !(flowConnection.flowArea > 0)) continue;

    (flowConnection.frictionPassages ??= []).push({
      length: tubeLength,
      hydraulicDiameter: tubeID,
      flowArea: aTubes,
      roughness: ROUGHNESS_DRAWN_TUBING,
      weight: 0.5,
    });
  }
}

/**
 * The drag of a sectioned exchanger's shell, half on each of the lines at its
 * ends. Its stream runs along the tubes, so what it rubs on is their outsides.
 * (A helical bank is crossed row by row: addHeatExchangerShellBundleLoss.)
 */
function addSectionedShellFriction(
  flowConnection: FlowConnection, plantState: PlantState, state: SimulationState,
): void {
  for (const nodeId of [flowConnection.fromNodeId, flowConnection.toNodeId]) {
    if (!nodeId.endsWith('-shell')) continue;
    const hx = plantState.components.get(nodeId.slice(0, -'-shell'.length)) as HeatExchangerComponent | undefined;
    if (hx?.type !== 'heatExchanger' || hx.tubeModel !== 'sectioned' || hx.hxType === 'helical') continue;
    const shell = state.flowNodes.get(nodeId)!;
    (flowConnection.frictionPassages ??= []).push({
      // A U-tube goes up the shell and back down; the shell's stream goes up it once
      length: hxTubeLength(hx as any) / (hx.hxType === 'utube' ? 2 : 1),
      hydraulicDiameter: shell.hydraulicDiameter, flowArea: shell.flowArea,
      roughness: ROUGHNESS_DRAWN_TUBING, weight: 0.5,
    });
  }
}

/**
 * Create a flow connection from a plant connection
 */
/**
 * The fuel of every core that is a single node, a pebble bed or a bundle of
 * rods, as the resistance it is to the lines that run through it. (A core of
 * several levels has its fuel between them: core-cells.ts. Of rods only the
 * first half of the bottom level is left for the lines at its foot, and the last
 * half of the top one for those at its head.)
 *
 * All the flow crosses the fuel once, between the lines at its foot and those at
 * its head, so half of it goes on each side. Each half is then priced at its own
 * end's fluid, cold going in and hot coming out, which for a core heated evenly
 * comes to the whole at its own mean. Several lines at one end share its half
 * by their areas, as they share the flow. A defuelling chute is a dead end and
 * takes no part. A core with lines at one end only has no flow through its fuel. A
 * hole that opens in the barrel later takes its share from the node (fuelToHole).
 */
function singleNodeFuel(plantState: PlantState, state: SimulationState): Map<Connection, FrictionPassage[]> {
  const beds = new Map<Connection, FrictionPassage[]>();
  for (const [id, core] of plantState.components) {
    const c = core as any;
    const grid = coreGrid(c);
    if (!(c.fuelRodCount > 0) || core.type === 'pool' || (c.fuelForm === 'pebbles' && !grid.single)) continue;
    const pebbles = c.fuelForm === 'pebbles' ? corePebbleGeometry(core) : undefined, rods = pebbles ? undefined : coreRodGeometry(core);
    const geo = (pebbles ?? rods)!;
    const fuel = (length: number, share?: number, level?: string): FrictionPassage =>
      pebbles ? pebbleBedPassage(pebbles, length, share) : rodBundlePassage(id, rods!, length, share, level);
    const middle = (c.coreBottomElevation ?? 0.5) + geo.activeHeight / 2;
    const foot: Connection[] = [], head: Connection[] = [];
    for (const line of plantState.connections) {
      const from = line.fromComponentId === id;
      if (!from && line.toComponentId !== id) continue;
      const other = plantState.components.get(from ? line.toComponentId : line.fromComponentId) as any;
      if (other?.pebbleChute) continue;
      const portId = from ? line.fromPortId : line.toPortId;
      const y = c.ports?.find((p: { id: string }) => p.id === portId)?.position.y ?? 0;
      const at = (from ? line.fromElevation : line.toElevation) ?? c.height / 2 - y;
      (at < middle ? foot : head).push(line);
    }
    if (!foot.length || !head.length) continue;
    const heightOf = (a: number): number => geo.activeHeight * (grid.levelBounds[a + 1] - grid.levelBounds[a]);
    const named = (a: number): string | undefined => grid.single ? undefined : grid.gasNodeIds[a];
    for (const [a, levelId] of grid.gasNodeIds.entries()) {
      const node = state.flowNodes.get(levelId);
      if (!node) throw new Error(`[Factory] Core '${id}' has no flow node '${levelId}' for its fuel to stand in.`);
      const bottom = (c.coreBottomElevation ?? 0.5) + grid.levelBounds[a] * geo.activeHeight - (a === 0 ? 0 : coreLevelBase(state, id, levelId));
      node.fuelPassage = { bottom, top: bottom + heightOf(a), passage: fuel(heightOf(a), 1, named(a)) };
    }
    for (const [lines, end] of [[foot, 0], [head, grid.nLevels - 1]] as const) {
      const total = lines.reduce((sum, l) => sum + (l.flowArea ?? 1), 0);
      for (const l of lines) {
        beds.set(l, [...(beds.get(l) ?? []), fuel(heightOf(end) / 2, (l.flowArea ?? 1) / total, named(end))]);
      }
    }
  }
  return beds;
}

/**
 * Velocity heads lost in the fittings of pipe `id`, for the stirring they give
 * (flame-acceleration.ts): one end's and then the other's. Lines sharing an end
 * count by their bores, so a small tap hardly tells. It is the fittings alone: what
 * the line is charged for a separator or a bed of pebbles is not in the pipe's bore.
 */
function pipeFittings(id: string, plantState: PlantState, state: SimulationState): number {
  const ends = new Map<string, { area: number; loss: number }>();
  const ids = assignFlowConnectionIds(plantState.connections);
  plantState.connections.forEach((c, i) => {
    const line = state.flowConnections.find(f => f.id === ids[i]);
    if (!line) return;
    // The fittings between two pipes are half in each
    const between = [c.fromComponentId, c.toComponentId].every(x => plantState.components.get(x)?.type === 'pipe');
    for (const port of [c.fromComponentId === id && c.fromPortId, c.toComponentId === id && c.toPortId]) {
      if (port === false) continue;
      const end = ends.get(port) ?? { area: 0, loss: 0 };
      ends.set(port, end);
      end.area += line.flowArea;
      end.loss += line.flowArea * (c.resistanceCoeff ?? DEFAULT_FORM_LOSS) * (between ? 0.5 : 1);
    }
  });
  return [...ends.values()].reduce((k, e) => k + e.loss / e.area, 0);
}

function createFlowConnectionFromPlantConnection(
  connection: Connection,
  plantState: PlantState,
  state: SimulationState
): FlowConnection | null {
  const fromComponent = plantState.components.get(connection.fromComponentId);
  const toComponent = plantState.components.get(connection.toComponentId);

  const fromIsEnvironment = !fromComponent && connection.fromComponentId === ENVIRONMENT_NODE_ID;
  const toIsEnvironment = !toComponent && connection.toComponentId === ENVIRONMENT_NODE_ID;
  if (fromIsEnvironment && toIsEnvironment) {
    throw new Error(
      `[Factory] Connection '${connection.fromComponentId}' -> '${connection.toComponentId}': ` +
      `a line cannot run from the environment to the environment.`
    );
  }
  if ((!fromComponent && !fromIsEnvironment) || (!toComponent && !toIsEnvironment)) {
    console.warn(`[Simulation] Connection references missing component`);
    return null;
  }

  const fromNodeId = portNodeId(plantState, connection.fromComponentId, connection.fromPortId, connection.fromElevation);
  const toNodeId = portNodeId(plantState, connection.toComponentId, connection.toPortId, connection.toElevation);

  // Gravity along the connection runs between the two CONNECTION POINTS: each
  // component's base (the ground under it plus its own elevation) plus the
  // port's height above that base - the same point pressureAtConnection
  // prices the node-side head to. (It used to be base to base only, which
  // made a nozzle 5 m up a tank drive as if it were at the bottom.) A port
  // without an elevation of its own sits at mid-height of its node.
  //
  // The ENVIRONMENT end has no geometry of its own. It sits at the same
  // physical point as the port it faces unless the connection states an
  // elevation for it, which is then read as a height above the local
  // GROUND beside the other component (a stack, a drain outfall). Either
  // way a vent to open air carries no head no density difference put there,
  // and a liner crack drains at its own depth rather than having to climb
  // to grade first.
  //
  // A PIPE end is the one point that is not read from the connection.
  // Construction writes half a diameter there ("the pipe is small, the
  // connection is at its center") for BOTH of a pipe's ends, because a pipe
  // has no internal height to hang a port on; a well-mixed pipe answers
  // every line at the one pressure it has, which lives at the middle of its
  // run (see pipeMidRun). Pricing gravity to that point is what splits the
  // weight of a sloped run between the lines at its two ends instead of
  // charging all of it to one of them.
  const plantEnd = (fromComponent ?? toComponent)!;
  const groundBesideThePlant = terrainHeightAt(buildTerrain, plantEnd.position);
  const localElevationOf = (
    component: PlantComponent | undefined,
    stated: number | undefined,
    nodeId: string,
  ): number | undefined => {
    if (component?.type === 'pipe') return 0;
    // A room of a building, or a level of an ice bed, starts partway up the
    // component the height was given over
    const node = state.flowNodes.get(nodeId);
    if (stated === undefined || !node || (component?.type !== 'building' && component?.type !== 'iceCondenser')) return stated;
    return stated - (node.elevation - absoluteBase(component));
  };
  // A separator's ports open onto parts of its cross-section (the film on the
  // wall, the steam core), not onto heights the connection could state
  const separatorEnd = (component: PlantComponent | undefined, portId: string) =>
    component?.type === 'separator'
      ? { s: component, port: separatorPortKind(component.id, portId),
        ...separatorOpening(component, separatorPortKind(component.id, portId)) }
      : undefined;
  const fromSep = separatorEnd(fromComponent, connection.fromPortId);
  const toSep = separatorEnd(toComponent, connection.toPortId);
  const jetEnd = (component: PlantComponent | undefined, portId: string) =>
    component?.type === 'jetPump' ? { j: component, port: jetPumpPortKind(component.id, portId), areas: jetPumpAreas(component) } : undefined;
  const fromJet = jetEnd(fromComponent, connection.fromPortId), toJet = jetEnd(toComponent, connection.toPortId);
  const throatEnds = [fromJet, toJet].filter(e => e !== undefined && e.port !== 'discharge');
  if (throatEnds.length > 1) {
    throw new Error(`[Factory] '${fromComponent!.id}' and '${toComponent!.id}' are joined nozzle to nozzle: a line into one jet pump's ` +
      `throat cannot come straight out of another's. Put a pipe between them.`);
  }
  // A nodalized core's port heights are stated from the barrel's floor; the
  // level the port opens into counts from its own
  const inLevel = (component: PlantComponent | undefined, nodeId: string, local: number | undefined) =>
    component?.type === 'coreBarrel' && nodeId !== component.id && local !== undefined
      ? local - coreLevelBase(state, component.id, nodeId) : local;
  const localFrom = fromSep?.elevation ?? (fromJet && jetPumpPortElevation(fromJet.j, fromJet.port)) ??
    inLevel(fromComponent, fromNodeId, localElevationOf(fromComponent, connection.fromElevation, fromNodeId));
  const localTo = toSep?.elevation ?? (toJet && jetPumpPortElevation(toJet.j, toJet.port)) ??
    inLevel(toComponent, toNodeId, localElevationOf(toComponent, connection.toElevation, toNodeId));
  const pointOf = (
    component: PlantComponent | undefined,
    nodeId: string,
    localElevation: number | undefined,
  ): number | undefined => {
    if (!component) return localElevation === undefined ? undefined : groundBesideThePlant + localElevation;
    // The node's own reference elevation, which is what its local port
    // elevations are measured from and what pressureAtConnection prices head
    // against. It equals absoluteBase for every component but a pipe, whose
    // node sits at the middle of its run rather than at its start end.
    //
    // The port's height inside the node is read the way pressureAtConnection
    // reads it (nodePortElevation): a point node answers at its reference and
    // a port past the node's ends at the nearest end, so the line carries
    // the column beyond it. Charging the stated height here instead counts
    // that column on the line but never in the node - a standing loop head.
    const node = state.flowNodes.get(nodeId);
    if (node) return node.elevation + nodePortElevation(node, localElevation);
    return absoluteBase(component) + (localElevation ?? 0);
  };
  const fromPointOrEnv = pointOf(fromComponent, fromNodeId, localFrom);
  const toPointOrEnv = pointOf(toComponent, toNodeId, localTo);
  // A core barrel stands open at the bottom, a flat mouth hung over the vessel's
  // floor. Left to its bore it was taken for a hole three metres tall in the
  // vessel's side, or a drain in its floor, and either way drew up into the core
  // whatever puddle lay half a metre below it.
  const underBarrel = ([[fromComponent, toComponent, localFrom], [toComponent, fromComponent, localTo]] as const)
    .some(([barrel, vessel, at]) => barrel?.type === 'coreBarrel' && vessel !== undefined
      && barrel.containedBy === vessel.id && at !== undefined && at <= 0);
  const flatMouth = underBarrel ? FLUSH_MOUTH : undefined;
  // An ice bed's drains are many, and open flush in its floor: what stands an
  // inch deep over them runs in, however wide they are together
  const drainMouth = (component: PlantComponent | undefined, portId: string): number | undefined =>
    component?.type === 'iceCondenser' && iceCondenserPortKind(component.id, portId) === 'drain' ? FLUSH_MOUTH : undefined;
  const fromPoint = fromPointOrEnv ?? toPointOrEnv!;
  const toPoint = toPointOrEnv ?? fromPointOrEnv!;
  const elevationChange = toPoint - fromPoint;

  const flowArea = connectionFlowArea(connection, fromComponent, toComponent);
  // The bore the area implies, taking the section round. A connection that
  // states an area has stated its bore with it, and the two have to agree:
  // this used to be a flat 0.3 m for every line not touching a pipe, so a
  // 0.02 m2 tap (0.16 m across) carried a 0.3 m bore, and anything reading
  // the bore was answering for a line twice the width of the one the area
  // describes. burst-operator and the break renderer already derive it this
  // way; this makes the factory agree with them.
  let hydraulicDiameter = Math.sqrt(4 * flowArea / Math.PI);

  // A connection touching a PIPE component defaults to the pipe's own bore
  // and run: the stub connections the construction UI lays around an
  // auto-pipe carry no size of their own, and that is the pipe's size. But
  // an explicit area or length on the connection is honoured - a small tap
  // off a big header, an orifice, a nozzle block are all lines that leave a
  // pipe at less than its bore. (Until 2026-09-10 the pipe overrode both
  // unconditionally, so the Xe-100 plant preset's governed turbine-inlet
  // line inherited a 0.35 m bore and passed 270 kg/s, and no throttle could
  // ever sit on a line off a pipe.)
  const pipeEnd = fromComponent?.type === 'pipe' ? fromComponent
    : toComponent?.type === 'pipe' ? toComponent : undefined;
  if (pipeEnd) {
    const pipe = pipeEnd as any;
    if (connection.flowArea === undefined) hydraulicDiameter = pipe.diameter;
    // A stated area keeps the bore that area implies, which is what it was
    // given above.
  }
  const roughness: number | undefined = (connection as any).roughness ?? (pipeEnd as any)?.roughness;
  // A connection with no run of its own touching a pipe is a stub: it spans
  // from the middle of each pipe it joins (where that pipe's node sits - see
  // pipeMidRun) to the joint, so it takes HALF of each such pipe's length.
  // The two stubs around an auto-pipe then add up to the pipe's own run.
  // (Until 2026-09-12 each stub took the WHOLE pipe length, so every piped
  // run carried twice its inertia.)
  const length = connection.length ?? unstatedConnectionLength(fromComponent, toComponent);

  // Connection point elevations, measured from each node's own reference -
  // the same points gravity was priced between above, so the head inside a
  // node and the head along the line between two nodes agree.
  //
  // The ENVIRONMENT end's reference is the terrain datum
  // (ENVIRONMENT_REFERENCE_ELEVATION), so its local elevation is its
  // ABSOLUTE one and pressureAtConnection prices the standard-air column
  // from the datum to the opening. That is the term that cancels the gas
  // column inside the plant: an opening 20 m up sees 101325 - rho_air*g*20
  // outside and the building's own gas column inside, and when the two gases
  // match the difference is zero at every height - no draft through a cold
  // vented building, a real chimney through a hot one.
  const connFromElevation = fromComponent
    ? localFrom : fromPoint - ENVIRONMENT_REFERENCE_ELEVATION;
  const connToElevation = toComponent
    ? localTo : toPoint - ENVIRONMENT_REFERENCE_ELEVATION;

  // Auto-detect phase tolerance for condenser bottom connections
  // If fromPhaseTolerance isn't set, and this is a condenser with a low elevation connection,
  // set a small tolerance so it draws liquid when there's meaningful liquid present,
  // but switches to mixture/vapor when the hotwell is nearly empty.
  // Using 0.01m (1cm) as minimum liquid level for "pure liquid" draw.
  let fromPhaseTolerance = connection.fromPhaseTolerance;
  // A pump casing is not a tank: its top-discharge nozzle takes what is at
  // the top of the casing with no sloshing band around the interface (the
  // default 10 cm smear is a fifth of a half-metre casing, and it left the
  // last fifth of a filling casing's air with no way out). Gas until the
  // casing is full, liquid from then on - which is how a casing primes.
  if (fromPhaseTolerance === undefined && fromComponent?.type === 'pump') {
    fromPhaseTolerance = 0;
  }
  if (fromPhaseTolerance === undefined && fromComponent?.type === 'condenser') {
    // Check if connection is at the bottom (fromElevation near 0 or undefined)
    const connElev = connFromElevation ?? 0;
    if (connElev < 0.2) {
      fromPhaseTolerance = 0.01; // Draw liquid if level > 1cm, otherwise mixture
    }
  }

  // Same for toNode (in case flow reverses)
  let toPhaseTolerance = connection.toPhaseTolerance;
  if (toPhaseTolerance === undefined && toComponent?.type === 'condenser') {
    const connElev = connToElevation ?? 0;
    if (connElev < 0.2) {
      toPhaseTolerance = 0.01;
    }
  }

  // The vanes and the pick-off ring are charged on the line into the
  // separator, on that line's own area
  // (a jet pump states the loss of its own suction, and nothing stands before it)
  const suction = throatEnds.some(e => e!.port === 'suction');
  let resistanceCoeff = connection.resistanceCoeff ?? (suction ? 0 : DEFAULT_FORM_LOSS);
  for (const e of [fromSep, toSep]) {
    if (e?.port === 'inlet') resistanceCoeff += e.s.lossCoefficient * (flowArea / separatorFlowArea(e.s)) ** 2;
  }
  // A defuel chute stands full of pebbles, from the core down to the pipe's
  // node at the middle of its run
  for (const [chute, core] of [[fromComponent, toComponent], [toComponent, fromComponent]] as const) {
    const pipe = chute as PipeComponent | undefined;
    if (pipe?.type !== 'pipe' || !pipe.pebbleChute || (core as any)?.fuelForm !== 'pebbles') continue;
    const bore = Math.PI * pipe.diameter * pipe.diameter / 4;
    resistanceCoeff += packedPebbleLoss(length + pipe.length / 2, corePebbleGeometry(core!).pebbleDiameter) * (flowArea / bore) ** 2;
  }

  return {
    id: `flow-${connection.fromComponentId}-${connection.toComponentId}`,
    fromNodeId,
    toNodeId,
    flowArea,
    hydraulicDiameter,
    length,
    elevation: elevationChange,
    fromElevation: connFromElevation,
    toElevation: connToElevation,
    fromPhaseTolerance: fromSep?.tolerance ?? fromPhaseTolerance,
    toPhaseTolerance: toSep?.tolerance ?? toPhaseTolerance,
    fromOpeningHeight: fromSep?.openingHeight ?? connection.fromOpeningHeight ?? flatMouth ?? drainMouth(fromComponent, connection.fromPortId),
    toOpeningHeight: toSep?.openingHeight ?? connection.toOpeningHeight ?? flatMouth ?? drainMouth(toComponent, connection.toPortId),
    fromHoleDiameter: connection.fromHoleDiameter,
    toHoleDiameter: connection.toHoleDiameter,
    // FORM-loss coefficient: user-specifiable per connection (loop hydraulics
    // are a real design lever - the default 5 costs a PWR primary loop ~30%
    // of its rated flow), default 5.
    //
    // Wall friction is NOT in here any more - it is derived live from the
    // geometry below (pipe-friction.ts). So this 5 now means only the
    // fittings a connection does not enumerate: a nozzle in and a nozzle out
    // (0.5 + 1.0), a couple of elbows, a header tee. That is a stand-in for
    // unmodelled hardware rather than a physical derivation, and it is kept
    // at 5 deliberately - every preset's hydraulics were tuned against it,
    // and the geometric friction a plant pipe adds on top (f*L/D is ~0.06 for
    // a 2 m run of 0.7 m bore) is far too small to replace it.
    resistanceCoeff,
    // Wall roughness: the connection's own, or that of the pipe it takes its
    // bore from. Unset leaves the default (commercial steel pipe) to
    // connectionFrictionPassages.
    ...(roughness !== undefined ? { roughness } : {}),
    // Vena-contracta discharge coefficient for choked flow. Only burst-created
    // break connections used to be able to set this, so an ordinary connection
    // could never be told it was a sharp orifice (0.61) or a smooth nozzle
    // (~1.0) - it silently got the 0.85 default. Left undefined here so
    // computeChokeLimit's own default still applies when unspecified.
    ...(connection.breakDischargeCoeff !== undefined
      ? { breakDischargeCoeff: connection.breakDischargeCoeff }
      : {}),
    // Initial flow (kg/s): lets a preset start with its loops already
    // circulating instead of slamming from zero, which matters for cores
    // whose reactivity feedback depends on the flow-dependent void state.
    massFlowRate: connection.initialFlowRate ?? 0,
    // Seeded flows need their PHASE seeded too: the draw-enthalpy hooks key
    // on currentFlowPhase, and an unset phase prices a 3.5 MJ/kg steam draw
    // at 1.6 MJ/kg bulk mush - ~100 MW of phantom retained energy per
    // boiler bundle, +60 bar/s, on the very first steps of a design-point
    // start before the hydraulics classify the lines.
    currentFlowPhase: connection.initialFlowPhase,
    inertance: length / flowArea,
    ...(throatEnds.length > 0 ? { jetStream: throatEnds[0]!.port as 'drive' | 'suction' } : {}),
  };
}

// ============================================================================
// Wall thermal nodes (experiment - see the call site in
// createSimulationFromPlant for the policy description)
// ============================================================================

function wallNodePolicy(): 'none' | 'rpv-bui' | 'thick' | 'all' {
  // globalThis dance: 'process' exists under node/tsx but not in the browser
  // build (no @types/node in the front-end tsconfig)
  const env = (globalThis as { process?: { env?: Record<string, string> } }).process?.env;
  const p = env?.WALL_NODES;
  if (p === 'none' || p === 'rpv-bui' || p === 'thick' || p === 'all') return p;
  // Default: everything that holds pressure. This was 'rpv-bui' (reactor
  // vessels + buildings) on the 2026-07-08 finding that the wider tiers
  // "tripled the node count for no visible physics change" - true of the
  // transients benchmarked then, and false now that creep-rupture reads
  // these components.
  //
  // Without metal, burst-operator falls back to a first-order lag of the
  // FLUID temperature, so a valve is creep-checked at the temperature of
  // whatever is inside it. The Xe-100 MSSV, dead-ended on a hot line, was
  // taking 0.45 of its creep life in 700 s at a temperature no metal it is
  // made of ever actually reached. Metal that can lose heat is what makes
  // that number mean something.
  return 'all';
}

/**
 * Effective radiating area for two long concentric gray cylinders (m2).
 *
 *     A_eff = A_inner / (1/e_in + (r_in/r_out)(1/e_out - 1))
 *
 * so that Q = sigma * A_eff * (T_in^4 - T_out^4). This is the standard
 * two-surface enclosure result: the inner cylinder cannot see itself, so
 * every photon it emits lands on the outer one, and the correction term is
 * the share the outer surface reflects back weighted by the area ratio.
 * Both the reflector-to-vessel gap and a cavity cooling panel around a
 * vessel are this same geometry.
 */
export function concentricGrayBodyArea(
  innerRadius: number,
  outerRadius: number,
  height: number,
  innerEmissivity: number,
  outerEmissivity: number,
): number {
  const innerArea = 2 * Math.PI * innerRadius * height;
  return innerArea / (
    1 / innerEmissivity +
    (innerRadius / outerRadius) * (1 / outerEmissivity - 1)
  );
}

/**
 * Graphite reflector thermal nodes and the passive heat path they carry.
 *
 * The reflector is not just a neutron economy device. On a pebble bed it is
 * a few hundred tonnes of graphite - comparable to the fuel - and it is the
 * only route decay heat has out of the core once the coolant stops moving.
 * The chain wired here is
 *
 *   fuel -> pebble graphite -> [packed bed: conduction + T^3 radiation]
 *        -> reflector -> [gray-body radiation across the downcomer]
 *        -> vessel wall -> (existing) convection to containment
 *
 * which is the mechanism behind gas-reactor walk-away safety. Every link is
 * temperature-dependent and evaluated live, so the path strengthens by
 * itself as the core heats up - nothing is switched on.
 *
 * Runs as a post-pass so the vessel wall node it radiates to already exists.
 */
function createReflectorThermalNodes(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    const coreComp = component as any;
    const hasFuel = coreComp.fuelRodCount > 0;
    const isCore = hasFuel && (
      component.type === 'coreBarrel' ||
      component.type === 'reactorVessel' ||
      component.type === 'vessel');
    if (!isCore) continue;

    const thickness = coreComp.reflectorThickness ?? 0;
    if (thickness <= 0) continue;

    const reflectorId = `${id}-reflector`;
    if (state.thermalNodes.has(reflectorId)) continue;

    // Same coolant resolution as the core's own convection wiring: a core
    // barrel is its own coolant volume, a legacy reactor vessel points at
    // its inside-barrel node.
    const coolantFlowNodeId = component.type === 'reactorVessel'
      ? ((component as any).insideBarrelId || id)
      : id;
    const coolantNode = state.flowNodes.get(coolantFlowNodeId);

    const refGeo = coreReflectorGeometry(component);
    const isPebbleBed = coreComp.fuelForm === 'pebbles';
    const coreBottomElevation = coreComp.coreBottomElevation ?? 0.5;

    // The reflector starts at the temperature of the coolant ENTERING the
    // core - the fluid in the vessel that contains it - not of the core's
    // own coolant node, which is lumped at the outlet temperature. Its outer
    // face has over twice the area of the inner one and is swept by the full
    // inlet flow, so an operating plant holds it much nearer the cold side:
    // the Xe-100's graphite rides some 50 K above its cold helium, against
    // 365 K between cold and hot leg. Started at the 750 C outlet instead it
    // spent three hours handing 140 GJ back to the helium (60 MW at first),
    // and the rods held fission power down by that much the whole time. A
    // bare core with no containing vessel has only its own coolant to go by.
    const inletNode = state.flowNodes.get((component as any).containedBy);
    const startNode = inletNode ?? coolantNode;
    if (!startNode) {
      throw new Error(
        `[Factory] Core ${id}: reflector has no coolant node to take a starting ` +
        `temperature from (neither '${(component as any).containedBy}' nor '${coolantFlowNodeId}' exists).`
      );
    }

    // Two shells (see coreReflectorGeometry): `-reflector` against the core,
    // `-reflector-outer` against the cold side, each cut into one axial
    // segment per core level (core-reflector.ts). The outer shell starts at
    // the inlet temperature as above; the inner one sits between that and
    // the core coolant and starts midway.
    const grid = coreGrid(coreComp);
    const refl = segmentReflector(id, refGeo, grid, NBG_18.density);
    const outerId = (component as any).containedBy;
    const outerNode = outerId ? state.flowNodes.get(outerId) : undefined;
    // An explicit start overrides the derivation below, for a plant whose
    // settled graphite temperature is known. The derivation has to guess from
    // the coolant alone, and on the Xe-100 it leaves the OUTER shells - 146 of
    // the reflector's 205 t - some 86 K cold, because it cannot see the gamma
    // the graphite deposits in itself. That deficit is about 23 GJ, and the
    // plant spends three hours taking it out of the helium: fission power
    // starts 3.5 MW high and decays as the graphite fills.
    //
    // One value starts both shells at the mass mean, which gets the
    // reflector's TOTAL energy right: that is the part that takes hours. They
    // settle far apart, though (some 170 K on the Xe-100), and the gradient
    // moves heat while it forms, so both can be given.
    //
    // It also moves refReflectorTemp with it, since that defaults to the
    // reflector's initial mass-mean: starting at the settled temperature puts
    // the reflector's reactivity feedback at zero where the plant actually
    // runs, instead of carrying a standing offset from a cold guess.
    const start = (coreComp as { reflectorStartTemperature?: number | { inner: number; outer: number } })
      .reflectorStartTemperature;
    const explicitStart = typeof start === 'number' ? { inner: start, outer: start } : start;
    if (explicitStart !== undefined && !(explicitStart.inner > 0 && explicitStart.outer > 0)) {
      throw new Error(
        `[Factory] Core ${id}: reflectorStartTemperature is ${JSON.stringify(start)}, which is not a ` +
        `temperature. Give it the settled graphite temperature in kelvin, or drop it to let the ` +
        `coolant-based derivation stand.`);
    }
    const outerStart = explicitStart?.outer ?? startNode.fluid.temperature;
    // Level by level where the core is: a stated temperature is the one beside
    // a core at its outlet temperature, so a cooler level's graphite sits
    // proportionally nearer the inlet's.
    const profile = nodalizedCoreStart(component, grid, plantState);
    const besideLevel = (stated: number, level: number): number => !profile || profile.outlet === profile.inlet
      ? stated
      : profile.inlet + (stated - profile.inlet) * (profile.gas[level] - profile.inlet) / (profile.outlet - profile.inlet);
    const outerStartAt = (level: number): number =>
      explicitStart ? besideLevel(explicitStart.outer, level) : outerStart;
    const innerStartAt = (level: number): number => {
      if (explicitStart) return besideLevel(explicitStart.inner, level);
      const gas = profile?.gas[level] ?? coolantNode?.fluid.temperature;
      return gas === undefined ? outerStart : 0.5 * (gas + outerStart);
    };
    const shell = (
      shellId: string, label: string, temperature: number, mass: number,
      faceArea: number, gasNodeId: string | undefined,
    ): ThermalNode => ({
      id: shellId,
      label,
      temperature,
      mass,
      // Graphite cp runs 710 -> 2020 J/kg-K across the range this node
      // actually visits, so it uses the temperature-dependent model; the
      // constant is only a fallback for consumers that ignore the model.
      specificHeat: 1700,
      specificHeatModel: 'graphite',
      thermalConductivity: reflectorConductivity(temperature),
      conductivityModel: 'graphite',
      characteristicLength: refGeo.thickness / 2,
      surfaceArea: faceArea,
      heatGeneration: 0,
      // Graphite does not melt - it sublimes near 3900 K and holds its
      // strength well past steel's limit. Oxidation, not temperature, is
      // what destroys a reflector.
      maxTemperature: 3000,
      // The reflector burns too, but as a thick block rather than a sphere:
      // half the shell's thickness is the diffusion length, so it stays
      // reaction-controlled to far higher temperature than the pebbles and
      // is attacked essentially only on its exposed face - by whatever gas
      // is on that side of it.
      ...(gasNodeId ? {
        graphiteOxidation: {
          burnoff: 0,
          initialCarbonMass: mass,
          grade: 'NBG-18' as const,
          externalArea: faceArea,
          characteristicLength: refGeo.thickness / 4,
          associatedGasNode: gasNodeId,
        },
      } : {}),
    });
    const coreLabel = component.label || 'Core';
    const pebbleGeo = isPebbleBed ? corePebbleGeometry(component) : undefined;

    for (const seg of refl.segments) {
      const where = grid.nLevels === 1 ? '' : ` (level ${seg.level + 1})`;
      const levelGasId = grid.gasNodeIds[seg.level];
      state.thermalNodes.set(seg.innerId, shell(
        seg.innerId, `${coreLabel} Reflector (inner)${where}`, innerStartAt(seg.level),
        seg.innerMass, seg.innerArea, levelGasId));
      state.thermalNodes.set(seg.outerId, shell(
        seg.outerId, `${coreLabel} Reflector (outer)${where}`, outerStartAt(seg.level),
        seg.outerMass, seg.outerArea, outerNode ? outerId : undefined));

      // Between the shells: graphite from one volume-mean radius to the
      // other, in parallel with the end cap's own axial path where there is
      // one (core-reflector.ts).
      state.thermalConnections.push({
        id: `conduction-${seg.innerId}-shells`,
        fromNodeId: seg.innerId,
        toNodeId: seg.outerId,
        conductance: 0, // the graphite path below is the whole of it
        graphiteConduction: {
          shapeFactor: seg.shellShapeFactor,
        },
      });

      // Inner face sees the coolant of its own level directly.
      state.convectionConnections.push({
        id: `convection-${seg.innerId}-inner`,
        thermalNodeId: seg.innerId,
        flowNodeId: levelGasId,
        surfaceArea: seg.innerArea,
        characteristicDiameter: 2 * refGeo.coreRadius,
        tubeBottomElevation: coreBottomElevation + seg.bottomOffset -
          coreLevelBase(state, grid.gasNodeIds[0], levelGasId),
        tubeHeight: seg.sideHeight,
      });

      if (!pebbleGeo) continue;

      // Core-to-reflector conduction across the packed bed, from the
      // outermost cell of this level. Two geometries, because the bed's own
      // heat generation is resolved in one case and not the other:
      //
      //  - one ring: 8*pi*H is the average-to-surface conductance of a
      //    UNIFORMLY HEATED cylinder (T_avg - T_surf = Q/(8*pi*k*H)), which
      //    is what a single lumped bed node is.
      //  - several rings: the outer ring's temperature sits at its own
      //    volume-mean radius and the generation inboard of it is carried by
      //    the other rings, so the path to the bed's edge is the ordinary
      //    cylindrical shell 2*pi*dz/ln(r2/r1) - the same form the
      //    ring-to-ring conduction in core-cells.ts already uses, so the
      //    radial chain is one consistent model from centreline to graphite.
      //
      // The series term is the inner shell's own inner half, from its face in
      // to its mean radius.
      const outerCell = grid.cells[seg.level][grid.nRings - 1];
      const bedShapeFactor = grid.nRings === 1
        ? 8 * Math.PI * seg.sideHeight
        : (2 * Math.PI * seg.sideHeight) / Math.log(
            refGeo.coreRadius /
            (ringMidRadiusFraction(grid, grid.nRings - 1) * refGeo.coreRadius));
      state.thermalConnections.push({
        id: `conduction-${id}-bed-reflector${grid.nLevels === 1 ? '' : `-z${seg.level + 1}`}`,
        fromNodeId: outerCell.matrixNodeId,
        toNodeId: seg.innerId,
        conductance: 0, // the bed IS the path - no parallel solid link
        packedBed: {
          gasNodeId: levelGasId,
          voidFraction: PEBBLE_BED_VOID_FRACTION, // random close packing of spheres
          particleDiameter: pebbleGeo.pebbleDiameter,
          emissivity: A3_3.emissivity,
          shapeFactor: bedShapeFactor,
          seriesShapeFactor:
            (2 * Math.PI * seg.sideHeight) /
            Math.log(refGeo.innerMidRadius / refGeo.coreRadius),
        },
      });
    }

    // Segment to segment, up each shell. This is the resistance that keeps a
    // hot level's graphite from dumping straight into the cold levels - the
    // whole reason the reflector is segmented at all.
    for (let a = 0; a + 1 < refl.segments.length; a++) {
      const lo = refl.segments[a], hi = refl.segments[a + 1];
      for (const [fromId, toId, shapeFactor] of [
        [lo.innerId, hi.innerId, refl.axialInnerShapeFactor[a]],
        [lo.outerId, hi.outerId, refl.axialOuterShapeFactor[a]],
      ] as [string, string, number][]) {
        state.thermalConnections.push({
          id: `conduction-${fromId}-axial`,
          fromNodeId: fromId,
          toNodeId: toId,
          conductance: 0, // the graphite path below is the whole of it
          graphiteConduction: { shapeFactor },
        });
      }
    }

    const reflectorNodeIds = refl.segments.flatMap(s => [s.innerId, s.outerId]);
    // Bound here rather than further down with the gamma shells: reactivity
    // feedback is a property of the graphite's temperature and does not
    // depend on whether the reflector found a downcomer to radiate into.
    bindReflectorFeedback(component, state, reflectorNodeIds);

    // Outer face: convection to whatever fills the downcomer, plus
    // gray-body radiation to the vessel wall. The radiation term is the one
    // that keeps working after the blowers stop.
    if (!outerNode) {
      console.warn(
        `[Factory] Core ${id}: reflector has no containing flow node ` +
        `(containedBy='${outerId}') - its outer face is adiabatic, so decay ` +
        `heat has no route to the vessel wall.`
      );
      continue;
    }

    for (const seg of refl.segments) {
      state.convectionConnections.push({
        // Keyed on the inner id so a 1-level core keeps the legacy
        // connection id `convection-<core>-reflector-outer`.
        id: `convection-${seg.innerId}-outer`,
        thermalNodeId: seg.outerId,
        flowNodeId: outerId,
        obstacle: true,
        surfaceArea: seg.outerArea,
        characteristicDiameter: 2 * refGeo.outerRadius,
      });
    }

    const wallId = `${outerId}-wall`;
    if (!state.thermalNodes.has(wallId)) {
      console.warn(
        `[Factory] Core ${id}: reflector has no vessel wall node ('${wallId}') to ` +
        `radiate to - the passive decay-heat path stops at the reflector. ` +
        `Check the wall-node policy.`
      );
      continue;
    }

    // Concentric gray surfaces: A_in / (1/e_in + (r_in/r_out)(1/e_out - 1)).
    const vesselComp = plantState.components.get(outerId) as any;
    const vesselRadius = (vesselComp?.innerDiameter ?? 2.2 * refGeo.outerRadius) / 2;

    // A few percent of fission power leaves the fuel as gammas and lands in
    // these shells rather than in the fuel node (gamma-deposition.ts). The
    // split follows the shells' own areal densities, so it moves with the
    // geometry; the rate operator takes the same total off the fuel.
    //
    // The gammas cross the reflector, then the barrel if there is one, then
    // the vessel wall. The WHOLE reflector is one absorber here - every
    // segment and both shells - because it is all the same graphite in the
    // same radius band, cut up for conduction and not for attenuation. The
    // reflector's share is then distributed over the segments by their
    // levels' POWER fractions, since the gammas are born where the fissions
    // are, and within a level between the two shells by mass, so neither is
    // heated out of proportion to its capacity.
    {
      const barrelWallNode = component.type === 'coreBarrel'
        ? state.thermalNodes.get(`${id}-wall`) : undefined;
      const vesselWallNode = state.thermalNodes.get(wallId);
      const shells: GammaShell[] = [
        {
          thermalNodeId: reflectorId, material: 'graphite',
          density: NBG_18.density, thickness: refGeo.thickness,
        },
      ];
      if (barrelWallNode) {
        shells.push({
          thermalNodeId: `${id}-wall`, material: 'steel',
          density: 7850, thickness: barrelWallNode.characteristicLength,
        });
      }
      if (vesselWallNode) {
        shells.push({
          thermalNodeId: wallId, material: 'steel',
          density: 7850, thickness: vesselWallNode.characteristicLength,
        });
      }
      const { shares, escaped } = gammaShellShares(shells);
      const levelPower = grid.cells.map(
        row => row.reduce((s, c) => s + c.powerFraction, 0));
      const powerTotal = levelPower.reduce((s, x) => s + x, 0);
      for (const { thermalNodeId, share } of shares) {
        if (thermalNodeId !== reflectorId) {
          const n = state.thermalNodes.get(thermalNodeId);
          if (n) n.gammaShare = (n.gammaShare ?? 0) + share;
          continue;
        }
        for (const seg of refl.segments) {
          const levelShare = powerTotal > 0
            ? share * levelPower[seg.level] / powerTotal
            : share / refl.segments.length;
          const inner = state.thermalNodes.get(seg.innerId);
          const outer = state.thermalNodes.get(seg.outerId);
          const mTotal = (inner?.mass ?? 0) + (outer?.mass ?? 0);
          if (mTotal <= 0) continue;
          if (inner) inner.gammaShare = levelShare * inner.mass / mTotal;
          if (outer) outer.gammaShare = levelShare * outer.mass / mTotal;
        }
      }
      const P = (component as any).thermalPower ?? state.neutronics?.nominalPower ?? 0;
      if (P > 0) {
        console.log(
          `[Factory] Gamma deposition off '${id}': ` +
          shares.map(s => `${s.thermalNodeId} ${(s.share * P / 1e6).toFixed(2)} MW`).join(', ') +
          `, ${(escaped * P / 1e6).toFixed(2)} MW on past the vessel`);
      }
    }

    // The reflector occupies the annulus between the active core and the
    // containing vessel, so it has to fit there. Before this node existed
    // reflectorThickness was pure neutronics with no geometric consequence,
    // so a plant can carry a thickness that does not physically fit.
    if (refGeo.outerRadius > vesselRadius) {
      console.error(
        `[Factory] GEOMETRY CONFLICT: core '${id}' has a ${refGeo.thickness.toFixed(2)} m ` +
        `reflector around a ${(2 * refGeo.coreRadius).toFixed(2)} m core, giving an outer ` +
        `diameter of ${(2 * refGeo.outerRadius).toFixed(2)} m - but it sits inside ` +
        `'${outerId}', whose inner diameter is only ${(2 * vesselRadius).toFixed(2)} m. ` +
        `The reflector does not fit. Its mass and heat path are still built as specified, ` +
        `so the vessel now contains more graphite than it has room for, and the ` +
        `reflector-to-wall radiation area is wrong. Fix by widening '${outerId}' to at ` +
        `least ${(2 * refGeo.outerRadius).toFixed(2)} m inner diameter, shrinking the core, ` +
        `or thinning the reflector.`
      );
    }
    const eWall = 0.8; // oxidised steel

    // A core barrel is steel wrapped around the reflector, so the graphite
    // cannot see the vessel: it conducts into the barrel, and the barrel is
    // what radiates across the downcomer. That puts the barrel's heat
    // capacity in the passive path and makes it a radiation shield between
    // core and vessel - and gives the barrel a temperature of its own, which
    // in a loss of forced cooling is one of the limits that matter.
    const barrelWallId = `${id}-wall`;
    const barrelWall = component.type === 'coreBarrel'
      ? state.thermalNodes.get(barrelWallId) : undefined;
    if (barrelWall) {
      const barrelHeight = barrelWall.surfaceArea / (2 * Math.PI * refGeo.outerRadius);
      const barrelOuterRadius = refGeo.outerRadius + barrelWall.characteristicLength;
      // Graphite from where each outer segment's temperature sits (its
      // volume-mean radius) out to the steel, then the steel's own inner half.
      // The barrel itself stays one node, so the segments all conduct into
      // the same steel; each gets the share of the barrel's height and area
      // that it actually faces. (An axially segmented barrel would be the
      // next refinement - the graphite is the dominant capacity here, and it
      // is the side that was short-circuiting the profile.)
      for (const seg of refl.segments) {
        const fLat = seg.lateralFraction;
        state.thermalConnections.push({
          id: `conduction-${seg.innerId}-barrel`,
          fromNodeId: seg.outerId,
          toNodeId: barrelWallId,
          conductance: 0, // the graphite path below is the whole of it
          graphiteConduction: {
            shapeFactor: (2 * Math.PI * barrelHeight * fLat) /
              Math.log(refGeo.outerRadius / refGeo.outerMidRadius),
            // The barrel's own inner half-thickness, live in its temperature:
            // this steel runs from startup cold to several hundred degrees in
            // a loss of forced cooling, and its k falls by nearly half across
            // that. A/(t/2) in metres, so conductance = k(T) * shapeFactor.
            seriesSolid: {
              material: 'carbon-steel',
              shapeFactor: (barrelWall.surfaceArea * fLat) /
                (barrelWall.characteristicLength / 2),
            },
          },
        });
      }
      const exchangeArea = concentricGrayBodyArea(
        barrelOuterRadius, vesselRadius, barrelHeight, eWall, eWall,
      );
      state.thermalConnections.push({
        id: `radiation-${barrelWallId}-${wallId}`,
        fromNodeId: barrelWallId,
        toNodeId: wallId,
        conductance: 0, // gas in between - radiation only
        radiationCoeff: exchangeArea,
      });
      console.log(
        `[Factory] Reflector '${reflectorId}': ${(refGeo.mass / 1000).toFixed(1)} t of ` +
        `${NBG_18.name} graphite, ${refGeo.thickness.toFixed(2)} m thick, conducting into ` +
        `${barrelWallId} (${(barrelWall.mass / 1000).toFixed(1)} t of steel), which radiates ` +
        `${exchangeArea.toFixed(1)} m2 (effective) to ${wallId}`
      );
      continue;
    }

    // No barrel (fuel loaded straight into a vessel): the reflector's own
    // outer face is what the vessel wall sees. Each segment radiates its own
    // share of that face, so a hot level radiates at its own temperature
    // rather than at the reflector's average - which, going as T^4, is not
    // the same thing.
    // refGeo.outerArea is the reflector's own lateral area, so pass the
    // height that generates it rather than re-deriving one.
    const totalHeight = refGeo.outerArea / (2 * Math.PI * refGeo.outerRadius);
    let exchangeArea = 0;
    for (const seg of refl.segments) {
      const segArea = concentricGrayBodyArea(
        refGeo.outerRadius, vesselRadius, totalHeight * seg.lateralFraction,
        NBG_18.emissivity, eWall,
      );
      exchangeArea += segArea;
      state.thermalConnections.push({
        id: `radiation-${seg.innerId}-wall`,
        fromNodeId: seg.outerId,
        toNodeId: wallId,
        conductance: 0, // gas in between - radiation only
        radiationCoeff: segArea,
      });
    }

    console.log(
      `[Factory] Reflector '${reflectorId}': ${(refGeo.mass / 1000).toFixed(1)} t of ` +
      `${NBG_18.name} graphite, ${refGeo.thickness.toFixed(2)} m thick, ` +
      `radiating ${exchangeArea.toFixed(1)} m2 (effective) to ${wallId}`
    );
  }
}

/**
 * Cut the ice condenser's one node into levels, each with its own ice and the
 * open plenum in with the lowest, and join them up: the bottom stands in what
 * comes in and melts first, the top in what is left of it.
 */
function divideIceBed(component: IceCondenserComponent, state: SimulationState): void {
  const { id } = component, sizes = iceCondenserSizes(component);
  const T = component.iceTemperature;
  if (!(T > 0 && T < ICE_MELTING_POINT)) throw new Error(`[Factory] '${id}': ice at ${T} K is not ice.`);
  const left = component.iceLeft ?? Array.from({ length: ICE_LEVELS }, () => component.iceMass / ICE_LEVELS);
  if (left.length !== ICE_LEVELS) throw new Error(`[Factory] '${id}': says how much ice is left at ${left.length} levels of ${ICE_LEVELS}.`);
  const whole = state.flowNodes.get(id)!, rise = component.bedHeight / ICE_LEVELS;
  for (let k = 0; k < ICE_LEVELS; k++) {
    const plenum = k === 0 ? sizes.plenumHeight : 0, height = plenum + rise;
    const volume = sizes.planArea * height - sizes.iceCrossSection * rise, share = volume / whole.volume;
    const { fluid } = whole;
    const nodeId = iceLevelNodeId(id, k);
    state.flowNodes.set(nodeId, {
      ...whole,
      id: nodeId,
      label: `${component.label || 'Ice Condenser'} (level ${k + 1} of ${ICE_LEVELS})`,
      volume, height,
      elevation: whole.elevation + (k === 0 ? 0 : sizes.plenumHeight + k * rise),
      fluid: {
        ...fluid,
        mass: fluid.mass * share,
        internalEnergy: fluid.internalEnergy * share,
        ...(fluid.ncg ? { ncg: scaleComposition(fluid.ncg, share) } : {}),
        ...(fluid.gasVolume !== undefined ? { gasVolume: fluid.gasVolume * share } : {}),
      },
      internalObstructions: [{ bottomElevation: plenum, topElevation: height, crossSectionalArea: sizes.iceCrossSection }],
    });
    state.thermalNodes.set(iceNodeId(id, k), {
      id: iceNodeId(id, k),
      label: `${component.label || 'Ice Condenser'} Ice (level ${k + 1} of ${ICE_LEVELS})`,
      temperature: T,
      mass: left[k],
      initialMass: component.iceMass / ICE_LEVELS,
      specificHeat: ICE_SPECIFIC_HEAT,
      thermalConductivity: 2.2,
      characteristicLength: component.basketDiameter,
      surfaceArea: sizes.basketArea / ICE_LEVELS,
      heatGeneration: 0,
      maxTemperature: ICE_MELTING_POINT,
      ice: { faceConductance: iceFaceConductance(component.basketDiameter, sizes.packing), film: 0, below: k > 0 ? iceNodeId(id, k - 1) : undefined },
    });
    state.convectionConnections.push({
      id: iceConvectionId(id, k),
      thermalNodeId: iceNodeId(id, k),
      flowNodeId: nodeId,
      obstacle: true,
      surfaceArea: sizes.basketArea / ICE_LEVELS,
      scaleWithMassOf: iceNodeId(id, k),
      meltingWall: true,
      roughness: ICE_ROUGHNESS,
      tubeBottomElevation: plenum,
      tubeHeight: rise,
      characteristicDiameter: component.basketDiameter,
      flowPassageArea: sizes.freeFlowArea,
      flowHydraulicDiameter: sizes.hydraulicDiameter,
    });
    if (k === 0) continue;
    // Water that lands on a level's floor runs on down through here against
    // the steam coming up (operators/exchange-flow.ts)
    const below = state.flowNodes.get(iceLevelNodeId(id, k - 1))!;
    state.flowConnections.push({
      id: `flow-${below.id}-${nodeId}`,
      fromNodeId: below.id,
      toNodeId: nodeId,
      flowArea: sizes.freeFlowArea,
      hydraulicDiameter: sizes.hydraulicDiameter,
      length: rise,
      elevation: 0,
      fromElevation: below.height,
      toElevation: 0,
      resistanceCoeff: ICE_LATTICE_LOSS,
      roughness: ICE_ROUGHNESS,
      massFlowRate: 0,
    } as FlowConnection);
  }
}

/** One outdoors has no gas of its own to work on, and gets nothing. */
function createRecombiners(plantState: PlantState, state: SimulationState): void {
  for (const component of plantState.components.values()) {
    if (component.type !== 'recombiner') continue;
    const { id } = component, capacity = recombinerCapacity(component);
    const holder = component.containedBy ? plantState.components.get(component.containedBy) : undefined;
    const room = holder ? state.flowNodes.get(containerNodeIdFor(component, holder, state)) : undefined;
    if (!room) {
      console.warn(`[Factory] Recombiner '${component.label || id}' is not inside anything that holds gas: it does nothing.`);
      continue;
    }
    const temperature = component.catalystTemperature ?? room.fluid.temperature;
    state.thermalNodes.set(catalystNodeId(id), {
      id: catalystNodeId(id),
      label: `${component.label || 'Recombiner'} Catalyst`,
      temperature,
      mass: CATALYST_MASS * capacity,
      ...solidNodeProperties('stainless-steel', temperature),
      characteristicLength: 0.0015,
      surfaceArea: CATALYST_AREA * capacity,
      heatGeneration: 0,
      maxTemperature: 1700,   // K - the steel under it melts
      recombiner: { capacity },
    });
    state.convectionConnections.push({
      id: catalystConvectionId(id),
      thermalNodeId: catalystNodeId(id),
      flowNodeId: room.id,
      surfaceArea: CATALYST_AREA * capacity,
      characteristicDiameter: CATALYST_HEIGHT,
      tubeBottomElevation: absoluteBase(component) + CATALYST_BOTTOM - room.elevation,
      tubeHeight: CATALYST_HEIGHT,
    });
  }
}

function createPoolStructures(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    if (component.type !== 'pool' || !state.flowNodes.has(id)) continue;
    const pool = component as PoolComponent, geo = poolRackGeometry(component);
    const top = rackCladId(id, RACK_SECTIONS - 1);
    const holder = component.containedBy ? plantState.components.get(component.containedBy) : undefined;
    const room = holder ? containerNodeIdFor(component, holder, state) : undefined;
    addPoolStructure(state, {
      poolId: id, label: component.label || 'Pool',
      side: pool.side ?? 12, depth: pool.depth ?? 12,
      wallThickness: pool.wallThickness ?? 1.2, coverThickness: pool.coverThickness ?? 0,
      rackTop: geo.bottomElevation + geo.activeHeight,
      rackNodeId: top, reach: geo.activeHeight / RACK_SECTIONS / 2,
      channelArea: geo.freeFlowArea, hydraulicDiameter: geo.flowHydraulicDiameter,
      rodArea: geo.rodOuterArea / RACK_SECTIONS, rodEmissivity: OXIDIZED_CLAD_EMISSIVITY,
      outsideNodeId: room && state.flowNodes.has(room) ? room : ENVIRONMENT_NODE_ID,
    });
  }
}

/**
 * Where a component's outside stands in the room around it, so that water on
 * the room's floor wets it up to its level (effectiveSurfaceAreas). Without
 * it the water wets the share of the outside that it fills of the ROOM, which
 * for a puddle in a containment is nothing. `bottom` is absolute; the area is
 * taken as spread evenly over `height`.
 */
function standingIn(
  state: SimulationState, roomId: string, bottom: number, height: number,
): { tubeBottomElevation?: number; tubeHeight?: number } {
  const room = state.flowNodes.get(roomId);
  if (!room || room.isBoundary || !(height > 0)) return {};
  return { tubeBottomElevation: bottom - room.elevation, tubeHeight: height };
}

/** What a component's insulation puts between its outer faces and the room, W/m-K: metal or fibre, hot, with its joints. */
const INSULATION_CONDUCTIVITY = 0.06;

/** Lag the outside of every component that says it is lagged. */
function insulateWalls(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    const thickness = component.insulationThickness ?? 0;
    if (thickness === 0) continue;
    if (!(thickness > 0)) throw new Error(`[Factory] '${id}': insulationThickness is ${thickness} m`);
    const faces = state.convectionConnections.filter(c => c.id.endsWith('-outer') && state.thermalNodes.has(c.thermalNodeId)
      && ['wall', 'shell-wall', 'head', 'lowerhead'].some(part => c.id === `convection-${id}-${part}-outer`));
    if (faces.length === 0) console.warn(`[Factory] '${id}' is insulated, but has no wall for the insulation to go on`);
    for (const c of faces) c.seriesResistance = (c.seriesResistance ?? 0) + thickness / INSULATION_CONDUCTIVITY;
  }
}

function createWallThermalNodes(plantState: PlantState, state: SimulationState): void {
  const policy = wallNodePolicy();
  if (policy === 'none') return;
  const envThick = (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WALL_THICK_MIN;
  const thickMin = envThick ? parseFloat(envThick) : 0.0254;
  // The wall the burst state will be built from (same rating, same sizing)
  const wallOf = (id: string, component: PlantComponent) => {
    const rating = componentRatingBar(id, component, state, false);
    return rating === undefined ? null : componentWall(component, rating);
  };

  let created = 0;
  for (const [id, component] of plantState.components) {
    const comp = component as any;

    // A declared radiant surface OWNS its wall: the whole point of the
    // component is the metal that faces the other one, so its geometry
    // comes from the radiantSurface block and not from the component's own
    // shape (a bank of standpipes lumped into one flow node has a bore, not
    // a diameter). It gets a wall under EVERY policy for the same reason an
    // HX shell does - without one there is nothing to radiate to, and the
    // heat path the plant was built around silently does not exist.
    const surface: RadiantSurface | undefined = comp.radiantSurface;
    if (surface && !state.thermalNodes.has(`${id}-wall`)) {
      const flow = state.flowNodes.get(id);
      if (!flow) {
        console.error(
          `[Factory] '${id}' declares a radiant surface but has no flow node of its ` +
          `own, so there is nothing for the absorbed heat to go into. The surface is ` +
          `skipped - give it a component type that holds fluid (pipe, tank, vessel).`
        );
        continue;
      }
      const area = Math.PI * surface.diameter * surface.height;
      state.thermalNodes.set(`${id}-wall`, {
        id: `${id}-wall`,
        label: `${component.label || id} surface`,
        temperature: flow.fluid.temperature,
        mass: area * surface.thickness * SOLID_DENSITY[thermalMaterialOf(comp.material)],
        ...solidNodeProperties(thermalMaterialOf(comp.material), flow.fluid.temperature),
        characteristicLength: surface.thickness,
        surfaceArea: area,
        heatGeneration: 0,
        maxTemperature: 1700,
      });
      // Inner face: the metal dumps into its own coolant. A panel of tubes
      // is lumped into one node, so the convection has to be told the tube
      // bore - the lump's nominal diameter is not a flow passage.
      state.convectionConnections.push({
        id: `convection-${id}-wall`,
        thermalNodeId: `${id}-wall`,
        flowNodeId: id,
        surfaceArea: area,
        characteristicDiameter: surface.hydraulicDiameter ?? surface.diameter,
      });
      // Back face: natural convection to whatever fills the cavity. Real
      // cavity coolers pick up a useful minority of their load this way,
      // and it is the path that keeps working if the radiating body cools.
      const cavityId = component.containedBy;
      if (cavityId && state.flowNodes.has(cavityId)) {
        state.convectionConnections.push({
          id: `convection-${id}-wall-outer`,
          thermalNodeId: `${id}-wall`,
          flowNodeId: cavityId,
          obstacle: true,
          surfaceArea: area,
          characteristicDiameter: surface.diameter,
          ...standingIn(state, cavityId, absoluteBase(component), surface.height),
        });
      }
      created++;
      continue;
    }

    // Heat exchangers have no flow node under their bare id (they build
    // `-tube` and `-shell`), so the generic lookup below never reaches
    // them - which historically left every SG shell with NO wall node and
    // therefore no creep or thermal-mass representation at all. The shell
    // is a primary pressure boundary; it gets a wall under EVERY policy,
    // like reactor vessels. Inner face sees the shell-side gas, outer face
    // the containing volume (an SG pressure vessel, containment air, ...).
    if (component.type === 'heatExchanger' && !state.thermalNodes.has(`${id}-wall`)) {
      const shellFlow = state.flowNodes.get(`${id}-shell`);
      if (shellFlow) {
        // The same shell the burst state is built from
        const { innerDiameter: dia, thickness: hxThick } = hxShellWall(comp);
        const len = Math.max(comp.width || 1, comp.height || 1);
        const hxArea = Math.PI * dia * len + 2 * Math.PI * (dia / 2) * (dia / 2);
        state.thermalNodes.set(`${id}-wall`, {
          id: `${id}-wall`,
          label: `${component.label || id} shell`,
          temperature: shellFlow.fluid.temperature,
          mass: hxArea * hxThick * SOLID_DENSITY[thermalMaterialOf(comp.material)],
          ...solidNodeProperties(thermalMaterialOf(comp.material), shellFlow.fluid.temperature),
          characteristicLength: hxThick,
          surfaceArea: hxArea,
          heatGeneration: 0,
          maxTemperature: 1700,
        });
        state.convectionConnections.push({
          id: `convection-${id}-wall`,
          thermalNodeId: `${id}-wall`,
          flowNodeId: `${id}-shell`,
          surfaceArea: hxArea,
          characteristicDiameter: dia,
        });
        // Ambient when nothing contains it - an outer face that exists only
        // sometimes leaves the shell adiabatic outside, which is metal with
        // nowhere to put its heat.
        const hxContainer = component.containedBy;
        state.convectionConnections.push({
          id: `convection-${id}-wall-outer`,
          thermalNodeId: `${id}-wall`,
          flowNodeId: hxContainer && state.flowNodes.has(hxContainer)
            ? hxContainer : 'atmosphere',
          obstacle: true,
          surfaceArea: hxArea,
          characteristicDiameter: dia,
          ...(hxContainer ? standingIn(state, hxContainer, absoluteBase(component), comp.height || 1) : {}),
        });
        created++;
      }
      continue;
    }

    // Cross-vessels own TWO metal boundaries. `${id}-wall` (built with the
    // flow nodes) is the INNER LINER, which separates the hot inner pipe from
    // the annulus and holds only their small differential. The pressure
    // boundary against the outside is the OUTER SHELL - the thing the annulus
    // exists to keep cool - and it had no thermal node at all, so the annulus
    // had no metal to creep. Same gap the HX shell had above, same fix.
    if (component.type === 'crossVessel' && !state.thermalNodes.has(`${id}-shell-wall`)) {
      const annulusFlow = state.flowNodes.get(`${id}-annulus`);
      if (annulusFlow) {
        const outerD = comp.outerDiameter;
        const shellThick = comp.wallThickness;
        // Wetted (inner) face is what convects; the metal volume is the true
        // annulus pi*(Ro^2-Ri^2)*L, not area*thickness on the OUTER diameter
        // (that overstates a thick-walled duct by ~2t/D - 3.4% at 60 mm on
        // 1.8 m). ~2.6 t/m of steel here, which is simply what heavy-wall
        // large-bore pipe weighs.
        const Ro = outerD / 2;
        const Ri = Ro - shellThick;
        const shellArea = 2 * Math.PI * Ri * comp.length;
        const shellVolume = Math.PI * (Ro * Ro - Ri * Ri) * comp.length;
        state.thermalNodes.set(`${id}-shell-wall`, {
          id: `${id}-shell-wall`,
          label: `${component.label || id} outer shell`,
          temperature: annulusFlow.fluid.temperature,
          mass: shellVolume * SOLID_DENSITY[thermalMaterialOf(comp.material)],
          ...solidNodeProperties(thermalMaterialOf(comp.material), annulusFlow.fluid.temperature),
          characteristicLength: shellThick,
          surfaceArea: shellArea,
          heatGeneration: 0,
          maxTemperature: 1700,
        });
        // Inner face on the cold return in the annulus
        state.convectionConnections.push({
          id: `convection-${id}-shell-wall`,
          thermalNodeId: `${id}-shell-wall`,
          flowNodeId: `${id}-annulus`,
          surfaceArea: shellArea,
          characteristicDiameter: outerD,
        });
        // Outer face on whatever the duct runs through
        const cvContainer = component.containedBy;
        state.convectionConnections.push({
          id: `convection-${id}-shell-wall-outer`,
          thermalNodeId: `${id}-shell-wall`,
          flowNodeId: cvContainer && state.flowNodes.has(cvContainer)
            ? cvContainer : 'atmosphere',
          obstacle: true,
          surfaceArea: shellArea,
          characteristicDiameter: outerD,
          ...(cvContainer ? standingIn(state, cvContainer, absoluteBase(component), outerD) : {}),
        });
        created++;
      }
      continue;
    }

    // A component's primary node, which for a building divided by floors is
    // its bottom room and NOT a node called `id` - there is no such node once
    // it has rooms. Only the start temperature is read from it, and every room
    // starts at the same fluid state, so the bottom one answers for all.
    const flowNode = state.flowNodes.get((component as any).simNodeId || id);
    if (!flowNode || flowNode.isBoundary) continue;
    if (state.thermalNodes.has(`${id}-wall`)) continue; // crossVessel etc.

    // Geometry per component family: inner surface area + wall thickness
    let area = 0;
    let thickness = 0;
    let isBuilding = false;
    // Set by the building case, for dividing its wall up among its rooms
    let buildingPerimeter = 0, buildingFootprint = 0;
    // What the wall starts at, and whether its inner face is wetted by the
    // component's own fluid. Both hold for everything except a core barrel.
    let startTemperature = flowNode.fluid.temperature;
    let innerFaceWetted = true;
    let faceDiameter: number = comp.innerDiameter ?? comp.width ?? comp.diameter ?? 1;
    // The foot of its outside, and how far up that goes
    let outsideBottom = absoluteBase(component), outsideHeight: number = comp.height ?? 0;
    switch (component.type) {
      case 'coreBarrel': {
        // The steel shell around the core. Under EVERY policy, like a
        // reactor vessel: it stands in the passive heat path between the
        // core and the vessel wall, it shields the vessel from the core's
        // radiation, and its creep life is read off this node.
        //
        // A graphite reflector sits between the core and the steel, so the
        // shell wraps the reflector: it is as wide as the bore stated for it,
        // or wider where the reflector does not fit inside that bore (the
        // presets, whose innerDiameter is the active core). And its inner face then touches graphite
        // (wired by createReflectorThermalNodes), not coolant. An open
        // cylinder: no heads.
        const reflector = comp.reflectorThickness ?? 0;
        faceDiameter = barrelBore(component);
        area = Math.PI * faceDiameter * comp.height;
        thickness = componentWall(component, 0)?.thickness ?? 0;
        innerFaceWetted = !(reflector > 0);
        // Steel between two bodies starts midway between them. Behind a
        // reflector both are the fluid outside (the reflector starts there
        // too); a bare barrel has its own coolant inside.
        const outside = component.containedBy
          ? state.flowNodes.get(component.containedBy) : undefined;
        if (outside) {
          startTemperature = innerFaceWetted
            ? 0.5 * (flowNode.fluid.temperature + outside.fluid.temperature)
            : outside.fluid.temperature;
        }
        break;
      }
      case 'reactorVessel': {
        // Cylindrical shell + upper head; the lower head has its own node
        // when a core is present (corium relocation) - avoid double counting.
        //
        // A vessel that states a closure weight (headSteelMass) carries the
        // head as its OWN node instead, so the head's area comes off the
        // shell here rather than being counted in both.
        const r = comp.innerDiameter / 2;
        area = Math.PI * comp.innerDiameter * comp.height;
        if (!(comp.headSteelMass > 0)) {
          area += 2 * Math.PI * r * r;
          outsideHeight += r;   // (a hemisphere has as much area per metre as the shell)
        }
        thickness = wallOf(id, component)?.thickness ?? 0;
        break;
      }
      case 'building': {
        if (policy !== 'rpv-bui' && policy !== 'thick' && policy !== 'all') break;
        isBuilding = true;
        if (comp.shape === 'cylinder') {
          const r = (comp.diameter ?? 20) / 2;
          buildingPerimeter = Math.PI * (comp.diameter ?? 20);
          buildingFootprint = Math.PI * r * r;
        } else {
          const w = comp.width ?? 20, l = comp.length ?? 20;
          buildingPerimeter = 2 * (w + l);
          buildingFootprint = w * l;
        }
        area = buildingPerimeter * comp.height + 2 * buildingFootprint;
        // The wall its rating sizes (wall-sizing.ts buildingWalls). The
        // thickness is the figure the dialog and the generators edit, and the
        // rating is derived FROM it (buildingRatingForWall), so the two are
        // two views of one wall and this re-derivation must land back on the
        // stored value. If it does not, something wrote one without the
        // other - and silently preferring either would be wrong: a plant
        // whose concrete is not the concrete it says it has heats, draws and
        // bursts differently. 1% covers the rating's stored rounding.
        // (Saves from before the steel form had walls that did not agree;
        // migrateBuildingWall settles those as they are loaded.)
        thickness = buildingWalls(buildingSpecOf(comp), comp.pressureRating ?? 0).wall;
        if (comp.wallThickness > 0 &&
            Math.abs(thickness - comp.wallThickness) > 0.01 * comp.wallThickness) {
          throw new Error(
            `[Factory] Building '${id}': its stored ${comp.wallThickness.toFixed(3)} m wall and its ` +
            `${(comp.pressureRating ?? 0).toFixed(2)} bar rating disagree - that rating sizes a ` +
            `${thickness.toFixed(3)} m wall. The thickness is the authority and the rating follows it; ` +
            `set pressureRating from buildingRatingForWall(buildingSpecOf(b), b.wallThickness).`);
        }
        break;
      }
      case 'tank': {
        if (policy === 'rpv-bui') continue;
        thickness = wallOf(id, component)?.thickness ?? 0;
        if (policy === 'thick' && thickness <= thickMin) continue;
        area = Math.PI * comp.width * comp.height +
          2 * Math.PI * (comp.width / 2) * (comp.width / 2);
        break;
      }
      case 'pipe': {
        if (policy === 'rpv-bui') continue;
        thickness = wallOf(id, component)?.thickness ?? 0;
        if (policy === 'thick' && thickness <= thickMin) continue;
        area = Math.PI * comp.diameter * comp.length;
        // (its elevation is that of its lowest point at each end)
        const rise = 2 * (pipeMidRun(comp) - outsideBottom);
        outsideBottom += Math.min(0, rise);
        outsideHeight = Math.abs(rise) + comp.diameter;
        break;
      }
      case 'separator': {
        if (policy === 'rpv-bui') continue;
        thickness = wallOf(id, component)?.thickness ?? 0;
        if (policy === 'thick' && thickness <= thickMin) continue;
        faceDiameter = component.barrelDiameter;
        area = component.units * Math.PI * component.barrelDiameter * component.height;
        break;
      }
      case 'jetPump': {
        if (policy === 'rpv-bui') continue;
        thickness = wallOf(id, component)?.thickness ?? 0;
        if (policy === 'thick' && thickness <= thickMin) continue;
        faceDiameter = component.outletDiameter;
        area = 4 * jetPumpVolume(component) / component.outletDiameter;
        break;
      }
      case 'pump':
      case 'valve': {
        if (policy !== 'all') continue;
        const wall = wallOf(id, component);
        if (!wall) continue;
        // Body ~ a cylinder two diameters long, sized to ENCLOSE THE NODE'S
        // OWN VOLUME rather than its bore.
        //
        // Taking the bore instead made the metal enclose a fraction of the
        // gas it is supposed to be in contact with: a relief valve with a
        // 0.1 m bore and a 0.14 m3 body got pi*D*2D = 0.063 m2 of wall, where
        // a cavity of that volume has at least 1.3 m2 of surface. The wall
        // came out at 1.1 kg - a 70 bar valve weighing as much as a brick -
        // and a helium circulator with 15.25 m3 of gas got a casing enclosing
        // 0.93 m3 of it.
        //
        // That is not a cosmetic error. These nodes exist to give the fluid
        // thermal inertia, and the valve's wall came to 0.27 TIMES its gas's
        // heat capacity where every vessel on the same circuit is 57 to 581
        // times. During a primary blowdown that one node had nothing holding
        // its temperature up, so it followed the gas down the isentropic curve
        // on its own and grazed the water model's 150 K floor, which stopped
        // the run. Nothing was wrong with the floor or with the blowdown.
        //
        // For a cylinder of volume V with length = 2D: V = pi D^3 / 2, and
        // the lateral plus end area is 2.5 pi D^2.
        const bodyV = state.flowNodes.get(id)?.volume ?? 0;
        const bodyD = bodyV > 0 ? Math.cbrt(2 * bodyV / Math.PI) : 0;
        area = bodyD > 0
          ? 2.5 * Math.PI * bodyD * bodyD
          : Math.PI * wall.innerDiameter * (2 * wall.innerDiameter);
        outsideHeight = bodyD > 0 ? bodyD : wall.innerDiameter;
        thickness = wall.thickness;
        break;
      }
      default:
        continue;
    }
    if (area <= 0 || thickness <= 0) continue;

    // The wall carries its WHOLE thickness now, divided into nodes through it
    // (wallSegmentThicknesses). It used to be lumped into one node with the
    // thermal thickness capped at 0.1 m, which was a stand-in for the same
    // physics: heat only reaches so far into concrete on transient
    // timescales, so crediting 2.1 m of it as one isothermal sink was wrong.
    // The cap was the right instinct and the wrong mechanism - it fixed how
    // MUCH mass participates but still held the whole of it at one
    // temperature, so the surface could not heat and the far face could not
    // stay cool. Segmenting gets both, and drops the 0.1 m.
    let mass: number;
    let cp: number;
    let conductivity: number;
    // What the wall is made of, for the cp(T)/k(T) model the node declares.
    // A building is a composite and gets no single material (the mixing rule
    // below is the composite), so its node keeps plain scalars; everything
    // else is the steel the user picked.
    let wallMaterial: SolidMaterial | undefined;
    if (isBuilding) {
      // Steel and concrete by their shares of the wall: heat capacity by
      // mass, conductivity through the thickness as the two in series. Both
      // constituents' properties come from the correlations at the wall's
      // starting temperature, so a cold shield building and a hot one no
      // longer get the same mixture numbers.
      //
      // steelFraction is required on BuildingComponent, so there is no default
      // to fall back on here - buildingSpecOf() is the one place that refuses
      // a building without it, loudly, and every path into this node has gone
      // through the factory's building handling first.
      const steelFrac = comp.steelFraction;
      const steelRho = steelFrac * SOLID_DENSITY['carbon-steel'];
      const concreteRho = (1 - steelFrac) * SOLID_DENSITY['concrete'];
      const rhoEff = buildingWallDensity(steelFrac);
      cp = (steelRho * solidSpecificHeat('carbon-steel', startTemperature) +
        concreteRho * solidSpecificHeat('concrete', startTemperature)) / rhoEff;
      conductivity = 1 / (
        steelFrac / solidThermalConductivity('carbon-steel', startTemperature) +
        (1 - steelFrac) / solidThermalConductivity('concrete', startTemperature));
      mass = area * thickness * rhoEff;
    } else {
      wallMaterial = thermalMaterialOf(comp.material);
      mass = area * thickness * SOLID_DENSITY[wallMaterial];
      cp = solidSpecificHeat(wallMaterial, startTemperature);
      conductivity = solidThermalConductivity(wallMaterial, startTemperature);
      // A stated weight wins over the derived one. The drawn surface times
      // the pressure wall misses every flange, nozzle reinforcement and
      // shell taper the vessel actually carries, and on a transient where
      // the vessel IS the heat sink that steel is most of the answer. Only
      // the heat capacity changes: the areas below stay geometric, because
      // they are what the fluid and the cavity see, and characteristicLength
      // stays the real wall, because that is what heat has to cross.
      const stated = comp.shellSteelMass;
      if (stated !== undefined) {
        if (!(stated > 0)) {
          throw new Error(
            `[Factory] '${id}': shellSteelMass is ${stated} - a stated steel weight must be ` +
            `a positive mass in kg.`);
        }
        console.log(`[Factory] ${id}: wall node takes its stated ${(stated / 1000).toFixed(1)} t ` +
          `of steel over the ${(mass / 1000).toFixed(1)} t its drawn ${(thickness * 1000).toFixed(0)} mm ` +
          `wall would give (x${(stated / mass).toFixed(2)})`);
        mass = stated;
      }
    }

    // What walls this component actually has. One for nearly everything; a
    // building divided by floors has one per ROOM - its own side walls, plus
    // the building's floor or roof where it is the bottom or top room - and
    // one per SLAB between a pair of rooms.
    //
    // A slab is the case the single-wall model could not express at all: it
    // has gas on BOTH faces, so it is a heat path between two rooms rather
    // than a one-sided sink. It gets it by being its own wall whose inner
    // face is the room below and whose outer face is the room above, which is
    // the mechanism a contained component's wall already uses.
    interface WallUnit {
      /** Node id prefix: `${wallId}` and `${wallId}-2..N` through the thickness. */
      wallId: string;
      label: string;
      area: number;
      thickness: number;
      /** The fluid the wetted face touches, or null for a face that does not. */
      innerFlowNodeId: string | null;
      /** The fluid the far face touches; resolved below when undefined. */
      outerFlowNodeId?: string;
    }
    // The fluid on this component's far side, which does not depend on which
    // of its walls we are building - hoisted so the vessel-head block after
    // the loop can still see it.
    //
    // The room it stands in, for a container divided by floors - NOT the
    // container's bare id, which is not a node at all once a building has
    // rooms. Getting that wrong would be quiet: the lookup would miss and the
    // wall would be cooled by the outdoors while standing in a hot cavity.
    const containerComp = component.containedBy
      ? plantState.components.get(component.containedBy) : undefined;
    const containerId = containerComp
      ? containerNodeIdFor(component, containerComp, state)
      : component.containedBy;
    const containerFluid = containerId && state.flowNodes.has(containerId)
      ? containerId
      : 'atmosphere';

    const rooms = isBuilding ? buildingRoomsOf(component) : [];
    let units: WallUnit[];
    if (isBuilding && rooms.length > 1) {
      units = [];
      for (const room of rooms) {
        const caps = (room.slabBelow ? 0 : buildingFootprint) +
          (room.slabAbove ? 0 : buildingFootprint);
        units.push({
          wallId: `${id}${room.suffix}-wall`,
          label: `${component.label || id} room ${room.index} wall`,
          area: buildingPerimeter * room.height + caps,
          thickness,
          innerFlowNodeId: `${id}${room.suffix}`,
        });
        // The slab above, declared once by the room below it so the pair do
        // not each build half a slab
        if (room.slabAbove && room.slabAbove.thickness > 0) {
          const above = rooms.find(r => r.index === room.slabAbove!.neighbourIndex)!;
          units.push({
            wallId: `${id}-slab${room.index}`,
            label: `${component.label || id} slab ${room.index}/${above.index}`,
            area: buildingFootprint,
            thickness: room.slabAbove.thickness,
            innerFlowNodeId: `${id}${room.suffix}`,
            outerFlowNodeId: `${id}${above.suffix}`,
          });
        }
      }
    } else {
      units = [{
        wallId: `${id}-wall`,
        label: `${component.label || id} wall`,
        area,
        thickness,
        innerFlowNodeId: innerFaceWetted ? id : null,
      }];
    }

    for (const unit of units) {
    // Divide the wall through its thickness. A composite building wall has no
    // single material, so it is meshed on the conductivity and capacity the
    // mixing rule above gave it; everything else on its own metal.
    const segments = isBuilding
      ? wallSegmentThicknesses(unit.thickness, 'concrete', startTemperature)
      : wallSegmentThicknesses(unit.thickness, wallMaterial!, startTemperature);
    // The outermost slice keeps whatever the rest did not take, so the masses
    // sum to the wall and a stated steel weight stays honoured exactly.
    const segmentIds = segments.map((_, i) => i === 0 ? unit.wallId : `${unit.wallId}-${i + 1}`);
    if (segments.length > 1) {
      console.log(`[Factory] ${unit.wallId}: divided into ${segments.length} nodes through its ` +
        `${(unit.thickness * 1000).toFixed(0)} mm (` +
        `${segments.map(s => (s * 1000).toFixed(1)).join('/')} mm from the wetted face)`);
    }
    // The mass this wall has is its own area and thickness; `mass` above was
    // computed for the whole component, so scale it rather than recomputing
    // the material mix - a stated steel weight stays honoured in proportion.
    const unitMass = mass * (unit.area / area) * (unit.thickness / thickness);
    segments.forEach((dx, i) => {
      state.thermalNodes.set(segmentIds[i], {
        id: segmentIds[i],
        label: segments.length === 1
          ? unit.label
          : `${unit.label} ${i + 1}/${segments.length}`,
        temperature: startTemperature,
        mass: unitMass * dx / unit.thickness,
        specificHeat: cp,
        thermalConductivity: conductivity,
        ...(wallMaterial ? {
          specificHeatModel: wallMaterial,
          conductivityModel: wallMaterial,
        } : {}),
        characteristicLength: dx,
        // Only the faces that touch a fluid convect; the area is carried on
        // every node because the renderer and the checks read it, but the
        // convection connections below are made to the end nodes alone.
        surfaceArea: unit.area,
        heatGeneration: 0,
        maxTemperature: isBuilding ? 1500 : 1700,
      });
      // Conduction to the slice outside this one: half of each in series
      if (i > 0) {
        const span = 0.5 * (segments[i - 1] + dx);
        state.thermalConnections.push({
          id: `conduction-${segmentIds[i - 1]}-${segmentIds[i]}`,
          fromNodeId: segmentIds[i - 1],
          toNodeId: segmentIds[i],
          conductance: conductivity * unit.area / span,
        });
      }
    });

    // Inner face: the WETTED slice <-> own fluid
    if (unit.innerFlowNodeId) {
      state.convectionConnections.push({
        id: `convection-${unit.wallId}`,
        thermalNodeId: segmentIds[0],
        flowNodeId: unit.innerFlowNodeId,
        surfaceArea: unit.area,
        characteristicDiameter: faceDiameter,
      });
    }

    // Outer face: wall <-> containing fluid (tank inside containment etc.),
    // and ambient when nothing contains it. `containedBy: undefined` already
    // means "stands in the open air" everywhere else in the model - it is
    // where the burst model sends a rupture - so it means the same here.
    //
    // This used to be buildings ONLY, which left every uncontained component
    // adiabatic on its outside: metal with an inner face and no outer one
    // soaks to whatever it holds and stops nowhere. Giving a valve a wall
    // without this would have moved its creep temperature by nothing at all,
    // only delayed it.
    //
    // Convection alone, deliberately. A genuinely bare 700 C surface would
    // shed several times more by RADIATION than by natural convection - but
    // real plant piping and valve bodies are lagged, which suppresses both,
    // and modelling the bare-metal radiation without the insulation that is
    // actually there would overshoot in the other direction. Convection to
    // ambient is the honest middle until insulation is a property.
    //
    // A slab names the room on its far side; everything else takes its
    // container, or the outdoors (both resolved above the unit loop).
    const outerFluid = unit.outerFlowNodeId ?? containerFluid;
    state.convectionConnections.push({
      id: `convection-${unit.wallId}-outer`,
      thermalNodeId: segmentIds[segmentIds.length - 1],
      flowNodeId: outerFluid,
      // (the far side of a slab is the next room's floor)
      obstacle: unit.outerFlowNodeId === undefined,
      surfaceArea: unit.area,
      characteristicDiameter: faceDiameter,
      // (a slab is a floor, not something standing on one)
      ...(isBuilding ? {} : standingIn(state, outerFluid, outsideBottom, outsideHeight)),
    });
    created++;
    }

    // A stated closure gets its own node. It sits over the upper plenum and
    // faces the cavity above the vessel, and it is deliberately NOT part of
    // the shell: cavity cooling panels are declared against the shell wall,
    // and a head lumped in with it would be cooled by panels it never sees.
    const headMass = comp.headSteelMass;
    if (component.type === 'reactorVessel' && headMass !== undefined) {
      if (!(headMass > 0)) {
        throw new Error(
          `[Factory] '${id}': headSteelMass is ${headMass} - a stated steel weight must be ` +
          `a positive mass in kg.`);
      }
      const r = comp.innerDiameter / 2;
      const headArea = 2 * Math.PI * r * r;
      // The closure's own plate thickness where it is known. It is a much
      // thicker forging than the shell - a flat bolted cover is sized by
      // bending, not hoop stress - so its lag is its own. Falls back to the
      // shell wall, which only makes the head respond faster than it should.
      const headThickness = comp.headThickness ?? thickness;
      state.thermalNodes.set(`${id}-head`, {
        id: `${id}-head`,
        label: `${component.label || id} head`,
        temperature: startTemperature,
        mass: headMass,
        specificHeat: cp,
        thermalConductivity: conductivity,
        ...(wallMaterial ? {
          specificHeatModel: wallMaterial,
          conductivityModel: wallMaterial,
        } : {}),
        characteristicLength: headThickness,
        surfaceArea: headArea,
        heatGeneration: 0,
        maxTemperature: 1700,
      });
      // Inner face on the vessel's own gas, outer face on the cavity
      state.convectionConnections.push({
        id: `convection-${id}-head`,
        thermalNodeId: `${id}-head`,
        flowNodeId: id,
        surfaceArea: headArea,
        characteristicDiameter: comp.innerDiameter,
      });
      state.convectionConnections.push({
        id: `convection-${id}-head-outer`,
        thermalNodeId: `${id}-head`,
        flowNodeId: containerFluid,
        obstacle: true,
        surfaceArea: headArea,
        characteristicDiameter: comp.innerDiameter,
        ...standingIn(state, containerFluid, outsideBottom + comp.height, r),
      });
      created++;
    }

    // The outside of a lower head that has its own node: the lowest steel
    // there is, and the first that water on the floor reaches
    const lowerHead = component.type === 'reactorVessel'
      ? state.thermalNodes.get(`${id}-lowerhead`) : undefined;
    if (lowerHead) {
      state.convectionConnections.push({
        id: `convection-${id}-lowerhead-outer`,
        thermalNodeId: lowerHead.id,
        flowNodeId: containerFluid,
        surfaceArea: lowerHead.surfaceArea,
        characteristicDiameter: comp.innerDiameter,
        ...standingIn(state, containerFluid, outsideBottom, comp.innerDiameter / 2),
        // One node through the steel: the outer half of it is in the way
        seriesResistance: lowerHead.characteristicLength / (2 * lowerHead.thermalConductivity),
        scaleWithMassOf: lowerHead.id,
      });
    }
  }
  if (created > 0) {
    console.log(`[Factory] Wall thermal nodes: policy '${policy}' created ${created}`);
  }
}

/**
 * The radiation link declared by every `radiantSurface` block.
 *
 * A gray-body connection between two wall nodes, evaluated live from both
 * metal temperatures - so a cavity cooling panel gets stronger by itself as
 * the vessel it faces heats up (T^4), which is exactly why such a system
 * needs no pump, no valve and no signal. Nothing here switches on.
 *
 * Runs after createWallThermalNodes so both walls exist.
 */
function createRadiantSurfaceConnections(plantState: PlantState, state: SimulationState): Map<string, [number, number]> {
  /** From where to where (absolute, m) each of them faces the other component. */
  const spans = new Map<string, [number, number]>();
  for (const [id, component] of plantState.components) {
    const surface: RadiantSurface | undefined = (component as any).radiantSurface;
    if (!surface) continue;

    const facingComp = plantState.components.get(surface.facesComponentId) as any;
    if (!facingComp) {
      console.error(
        `[Factory] '${id}' radiates to '${surface.facesComponentId}', which is not a ` +
        `component in this plant. The surface absorbs nothing - whatever heat path it ` +
        `was built for does not exist.`
      );
      continue;
    }
    const facingWallId = `${surface.facesComponentId}-wall`;
    if (!state.thermalNodes.has(facingWallId)) {
      console.error(
        `[Factory] '${id}' radiates to '${surface.facesComponentId}', but that component ` +
        `has no wall thermal node ('${facingWallId}') - there is no metal temperature to ` +
        `radiate from. Check the wall-node policy (WALL_NODES) or the component type.`
      );
      continue;
    }
    const ownWallId = `${id}-wall`;
    if (!state.thermalNodes.has(ownWallId)) {
      console.error(
        `[Factory] '${id}' declares a radiant surface but its own wall node ` +
        `('${ownWallId}') was never built, so the link has no cold side.`
      );
      continue;
    }

    // Outer radius of the facing component's pressure boundary. Every family
    // spells its geometry differently and guessing one would silently mis-size
    // the view factor, so an unknown shape is an error, not a default.
    let facingRadius: number | undefined;
    switch (facingComp.type) {
      case 'reactorVessel':
      case 'vessel':
        facingRadius = facingComp.innerDiameter / 2 + facingComp.wallThickness;
        break;
      case 'tank':
        facingRadius = facingComp.width / 2 + (facingComp.wallThickness ?? 0);
        break;
      case 'pipe':
        facingRadius = facingComp.diameter / 2 + (facingComp.thickness ?? 0);
        break;
      case 'crossVessel':
        facingRadius = facingComp.outerDiameter / 2;
        break;
      case 'building':
        facingRadius = facingComp.shape === 'cylinder'
          ? facingComp.diameter / 2 + buildingWalls(buildingSpecOf(facingComp), facingComp.pressureRating ?? 0).wall
          : undefined;
        break;
    }
    if (!(facingRadius! > 0)) {
      console.error(
        `[Factory] '${id}' radiates to '${surface.facesComponentId}' (${facingComp.type}), ` +
        `whose outer radius this pass does not know how to read. Add its geometry to ` +
        `createRadiantSurfaceConnections, or face a component with a cylindrical boundary.`
      );
      continue;
    }

    const ownRadius = surface.diameter / 2;
    if (Math.abs(ownRadius - facingRadius!) < 1e-9) {
      console.error(
        `[Factory] '${id}' and '${surface.facesComponentId}' have the same radius ` +
        `(${ownRadius.toFixed(2)} m), so neither encloses the other and the concentric ` +
        `view factor is meaningless. Separate them.`
      );
      continue;
    }

    // Whichever is narrower is the emitter - a cavity panel wraps its vessel,
    // but a cooled liner inside a furnace is wrapped BY it, and the same
    // formula covers both once the roles are read from the geometry.
    const panelEncloses = ownRadius > facingRadius!;
    const innerRadius = panelEncloses ? facingRadius! : ownRadius;
    const outerRadius = panelEncloses ? ownRadius : facingRadius!;
    const innerEmissivity = panelEncloses ? surface.facingEmissivity : surface.emissivity;
    const outerEmissivity = panelEncloses ? surface.emissivity : surface.facingEmissivity;

    // Radiation only happens where the two cylinders actually face each
    // other. A surface that reaches past what it faces would otherwise
    // exchange over metal that is not there - and because both ends move
    // independently (a vessel re-sourced from a drawing, a panel bank
    // re-stacked), a declared height that matched once will not stay matched.
    // So the exchange runs over the vertical OVERLAP, and says so when that
    // is less than the surface declares.
    const extent = (c: any): [number, number] | undefined =>
      typeof c?.elevation === 'number' && c?.height > 0
        ? [c.elevation, c.elevation + c.height] : undefined;
    const own = extent(component);
    const facing = extent(facingComp);
    let exchangeHeight = surface.height;
    if (own && facing) {
      const overlap = Math.min(own[1], facing[1]) - Math.max(own[0], facing[0]);
      if (!(overlap > 0)) {
        console.error(
          `[Factory] '${id}' spans ${own[0].toFixed(2)}-${own[1].toFixed(2)} m and ` +
          `'${surface.facesComponentId}' spans ${facing[0].toFixed(2)}-${facing[1].toFixed(2)} m - ` +
          `they do not overlap vertically, so they cannot radiate to each other. The heat path ` +
          `this surface was built for does not exist.`);
        continue;
      }
      if (overlap < surface.height - 1e-9) {
        exchangeHeight = overlap;
        console.log(
          `[Factory] Radiant surface '${id}': declared ${surface.height.toFixed(2)} m but only ` +
          `${overlap.toFixed(2)} m of it faces '${surface.facesComponentId}' ` +
          `(${facing[0].toFixed(2)}-${facing[1].toFixed(2)} m) - exchanging over the overlap`);
      }
    }

    const exchangeArea = concentricGrayBodyArea(
      innerRadius, outerRadius, exchangeHeight, innerEmissivity, outerEmissivity);
    const foot = absoluteBase(facingComp) - (facing?.[0] ?? 0);
    spans.set(`radiation-${surface.facesComponentId}-${id}`, own && facing
      ? [foot + Math.max(own[0], facing[0]), foot + Math.min(own[1], facing[1])]
      : [absoluteBase(facingComp), absoluteBase(facingComp) + (facingComp.height ?? surface.height)]);

    state.thermalConnections.push({
      id: `radiation-${surface.facesComponentId}-${id}`,
      fromNodeId: facingWallId,
      toNodeId: ownWallId,
      conductance: 0, // open gas gap - radiation only
      radiationCoeff: exchangeArea,
    });

    console.log(
      `[Factory] Radiant surface '${id}': ${exchangeHeight.toFixed(1)} m x ` +
      `${surface.diameter.toFixed(2)} m dia facing '${surface.facesComponentId}' ` +
      `(${(2 * facingRadius!).toFixed(2)} m dia), ${exchangeArea.toFixed(1)} m2 effective`
    );
  }
  return spans;
}

/** Oxidized steel, as the reflector's walls are taken. */
const BARE_STEEL_EMISSIVITY = 0.8;

/**
 * For each core of rods: what the rods radiate to the steel round them and that
 * to the vessel, and the steel in sections (wall-sections.ts). Returns the
 * sections of each wall, for the burst model.
 */
function divideCoreWalls(
  plantState: PlantState, state: SimulationState, spans: Map<string, [number, number]>,
): Map<string, WallSectionState[]> {
  const divided = new Map<string, WallSectionState[]>();
  for (const [id, core] of plantState.components) {
    const c = core as any;
    if (!(c.fuelRodCount > 0) || c.fuelForm === 'pebbles' || (core.type !== 'coreBarrel' && core.type !== 'reactorVessel')) continue;
    const own = state.thermalNodes.get(`${id}-wall`), node = state.flowNodes.get(id);
    if (!own || !node) continue;   // (wall nodes switched off)
    const geo = coreRodGeometry(core), floor = absoluteBase(core), bottom = c.coreBottomElevation ?? 0.5;
    const beside: [number, number] = [floor + bottom, floor + bottom + geo.activeHeight];
    const bore = core.type === 'coreBarrel' ? barrelBore(core) : c.innerDiameter;
    const width = coreCylinder(core).diameter;
    const grid = coreGrid(c), pitch = width * Math.sqrt(Math.PI / 4 / geo.rodCount);
    for (const [a, row] of grid.cells.entries()) {
      const outer = row[grid.nRings - 1], rods = `radiation-${id}-clad-wall${grid.single ? '' : `-z${a + 1}`}`;
      const from = beside[0] + grid.levelBounds[a] * geo.activeHeight, height = geo.activeHeight * (grid.levelBounds[a + 1] - grid.levelBounds[a]);
      const surface = concentricGrayBodyArea(width / 2, bore / 2, height, OXIDIZED_CLAD_EMISSIVITY, BARE_STEEL_EMISSIVITY);
      const levelNode = state.flowNodes.get(outer.gasNodeId)!;
      state.thermalConnections.push({
        id: rods, fromNodeId: outer.matrixNodeId, toNodeId: own.id, conductance: 0,
        // (with several rings, only the rest of the way from the middle of the outermost)
        radiationCoeff: grid.nRings === 1 ? bundleRadiatingArea(height, pitch, OXIDIZED_CLAD_EMISSIVITY, surface)
          : 1 / (1 / surface - Math.log(ringMidRadiusFraction(grid, grid.nRings - 1)) / (height * bundleRadialPath(pitch))),
        throughGas: { flowNodeId: levelNode.id, bottom: from - levelNode.elevation, height },
        scaleWithMassOf: outer.matrixNodeId,
      });
      spans.set(rods, [from, from + height]);
    }
    const levels = grid.single ? [] : grid.gasNodeIds.map(l => state.flowNodes.get(l)!);

    const walls = [core];
    const vessel = core.type === 'coreBarrel' && core.containedBy ? plantState.components.get(core.containedBy) : undefined;
    if (vessel?.type === 'reactorVessel' && state.thermalNodes.has(`${vessel.id}-wall`) && !divided.has(vessel.id)) {
      const gap = `radiation-${own.id}-${vessel.id}-wall`, v = vessel as any;
      const outside = state.flowNodes.get(vessel.id)!;
      state.thermalConnections.push({
        id: gap, fromNodeId: own.id, toNodeId: `${vessel.id}-wall`, conductance: 0,
        radiationCoeff: concentricGrayBodyArea(
          bore / 2 + own.characteristicLength, v.innerDiameter / 2, c.height, BARE_STEEL_EMISSIVITY, BARE_STEEL_EMISSIVITY),
        throughGas: { flowNodeId: vessel.id, bottom: floor - outside.elevation, height: c.height },
      });
      spans.set(gap, [floor, floor + c.height]);
      walls.push(vessel);
    }
    for (const wall of walls) {
      const w = wall as any, foot = absoluteBase(wall);
      const cap = wall.type === 'reactorVessel' && !(w.headSteelMass > 0) ? Math.PI * w.innerDiameter ** 2 / 2 : 0;
      const sections: WallSectionState[] = divideWall(
        state, `${wall.id}-wall`, foot, wallCuts(w.height, beside[0] - foot, beside[1] - foot), cap, spans, levels);
      if (wall.type === 'reactorVessel' && state.thermalNodes.has(`${wall.id}-lowerhead`)) sections[0].alsoNodeId = `${wall.id}-lowerhead`;
      divided.set(wall.id, sections);
      console.log(`[Factory] ${wall.id}-wall: ${sections.length} sections one above the other, cut at ` +
        `${sections.slice(1).map(s => s.bottom.toFixed(2)).join(', ')} m`);
    }
  }
  return divided;
}

/**
 * The tubes through a vessel's lower head: one thermal node for the welds that
 * hold them, all at one temperature (operators/lower-head.ts). It stands for
 * the steel round each tube on the head's inside face, two tube diameters
 * across and as deep as the weld; the head behind is thick beside that, so
 * heat spreads into it as from a disc on a half-space, 2 k D.
 */
/** Pa: what the vessel round a core is rated for; a core that stands in none goes by its coolant. */
function ratedPressure(core: PlantComponent, plantState: PlantState): number {
  const vessel = (core.containedBy ? plantState.components.get(core.containedBy) : core) as any;
  return vessel?.pressureRating > 0 ? vessel.pressureRating * 1e5 : (core as any).fluid?.pressure ?? 101325;
}

function addPenetrations(vessel: PlantComponent, vesselNode: FlowNode, state: SimulationState): void {
  const count = (vessel as ReactorVesselComponent).bottomPenetrations ?? 0;
  if (count === 0) return;
  const d = (vessel as ReactorVesselComponent).bottomPenetrationDiameter ?? DEFAULT_PENETRATION_DIAMETER;
  const head = state.thermalNodes.get(`${vessel.id}-lowerhead`)!;
  if (!(Number.isInteger(count) && count > 0 && d > 0)) {
    throw new Error(`[Factory] ${vessel.label || vessel.id}: ${count} bottom penetrations of ${d} m is not something that can be built.`);
  }
  const disc = 2 * d, area = count * Math.PI / 4 * disc ** 2;
  if (area > head.surfaceArea) {
    throw new Error(`[Factory] ${vessel.label || vessel.id}: ${count} penetrations of ${(d * 1000).toFixed(0)} mm do not fit in its ` +
      `lower head. With a weld round each they need ${area.toFixed(1)} m2 and it has ${head.surfaceArea.toFixed(1)}.`);
  }
  const id = `${vessel.id}-penetrations`, steel = thermalMaterialOf(PENETRATION_MATERIAL);
  state.thermalNodes.set(id, {
    id,
    label: `${vessel.label || 'Vessel'} bottom penetration welds`,
    temperature: vesselNode.fluid.temperature,
    mass: area * WELD_DEPTH * d * SOLID_DENSITY[steel],
    ...solidNodeProperties(steel, vesselNode.fluid.temperature),
    characteristicLength: WELD_DEPTH * d,
    surfaceArea: area,
    heatGeneration: 0,
    maxTemperature: 1273,
    meltingPoint: 1700,
    latentHeatFusion: 250e3,
  });
  state.convectionConnections.push({
    id: `convection-${id}`,
    thermalNodeId: id,
    flowNodeId: vesselNode.id,
    surfaceArea: area,
    characteristicDiameter: disc,
    tubeBottomElevation: 0,
    tubeHeight: disc,
  });
  state.thermalConnections.push({
    id: `conduction-${id}`,
    fromNodeId: id,
    toNodeId: head.id,
    // (at the temperatures where it matters)
    conductance: count * 2 * solidThermalConductivity(thermalMaterialOf((vessel as ReactorVesselComponent).material), 1000) * disc,
  });
}

/**
 * Ex-vessel debris bed + basemat nodes for MCCI (one per core in a vessel
 * inside a building). When the vessel lower head melts through, the
 * in-vessel corium pool pours into `${coreId}-corium-ex` on the building
 * floor and attacks the `${buildingId}-basemat` concrete (McciRateOperator).
 * A vessel standing in open air has no concrete cavity - the melt would
 * just spread on the ground - so MCCI is disabled with a warning.
 */
function createMcciNodes(plantState: PlantState, state: SimulationState): void {
  const coriumIds: string[] = [];
  for (const id of state.thermalNodes.keys()) {
    if (id.endsWith('-corium')) coriumIds.push(id);
  }
  for (const coriumId of coriumIds) {
    const corium = state.thermalNodes.get(coriumId)!;
    const coreId = coriumId.slice(0, -'-corium'.length);
    const coreComp = plantState.components.get(coreId);
    const vesselId = corium.associatedVesselNode;
    const vesselComp = vesselId ? plantState.components.get(vesselId) : undefined;
    const buildingId = vesselComp ? (vesselComp as any).containedBy : undefined;
    const buildingNode = buildingId ? state.flowNodes.get(buildingId) : undefined;
    const buildingComp = buildingId ? plantState.components.get(buildingId) : undefined;
    if (!buildingNode || !buildingComp) {
      console.warn(`[Factory] Vessel ${vesselId}: not inside a building - ` +
        `ex-vessel debris / MCCI disabled (no concrete cavity to attack)`);
      continue;
    }

    const footprint = buildingNode.flowArea; // building floor area (m²)
    state.thermalNodes.set(`${coreId}-corium-ex`, {
      id: `${coreId}-corium-ex`,
      label: `${coreComp?.label || 'Core'} ex-vessel debris`,
      associatedVesselNode: buildingId,
      temperature: buildingNode.fluid.temperature,
      mass: 1, // seed mass; the pour grows it (zero mass breaks dT/dt)
      initialMass: 1,
      ...(coreComp && fuelMakeupOf(coreComp as any).fuelMaterial === 'metal' ? {
        ...solidNodeProperties(coreFuelMaterial(coreComp), buildingNode.fluid.temperature),
        ...fuelMelting(coreFuelMaterial(coreComp)),
      } : {
        ...solidNodeProperties('corium-oxide', buildingNode.fluid.temperature),
        meltingPoint: 2400,     // corium-concrete mixture solidus scale
        latentHeatFusion: 300e3,
      }),
      characteristicLength: 0.2,
      surfaceArea: footprint,   // full-spread footprint (mass-scaled in use)
      heatGeneration: 0,        // decay-heat share deposited by HeatGeneration
      maxTemperature: 3200,
      metal: { zr: 0, fe: 0 },
      slagMass: 0,
    });

    // The concrete the melt interacts with. Mass covers the basemat PLUS
    // an equal notional layer of silicate ground below it, so ablation
    // continues smoothly after melt-through (the event fires when the
    // eroded depth exceeds characteristicLength = the structural basemat
    // thickness).
    if (!state.thermalNodes.has(`${buildingId}-basemat`)) {
      const basematThickness = (buildingComp as any).basematThickness ?? DEFAULT_BASEMAT_THICKNESS; // m
      state.thermalNodes.set(`${buildingId}-basemat`, {
        id: `${buildingId}-basemat`,
        label: `${buildingComp.label || 'Building'} basemat`,
        temperature: buildingNode.fluid.temperature,
        mass: footprint * basematThickness * 2 * CONCRETE_DENSITY,
        initialMass: footprint * basematThickness * 2 * CONCRETE_DENSITY,
        ...solidNodeProperties('concrete', buildingNode.fluid.temperature),
        characteristicLength: basematThickness,
        surfaceArea: footprint,
        heatGeneration: 0,
        maxTemperature: 1500,
      });
    }
    for (const fuel of coreSolidNodes(state.thermalNodes, coreId, 'fuel')) {
      fuel.meltLocations = [...(fuel.meltLocations ?? []),
        { nodeId: `${coreId}-corium-ex`, releaseTo: buildingId }];
    }
    console.log(`[Factory] MCCI nodes: ${coreId}-corium-ex on ${buildingId} floor ` +
      `(${footprint.toFixed(0)} m², basemat ${((buildingComp as any).basematThickness ?? DEFAULT_BASEMAT_THICKNESS)} m)`);
  }
}

/**
 * Pebble spill pass: a pebble bed can drain out through a break at or below
 * its bottom (PebbleSpillRateOperator). Builds, for every pebble core:
 *
 *  - the bed's spill descriptor on its matrix node (pebbleBed): which flow
 *    nodes' breaks can let pebbles out - the bed's own coolant node, then
 *    each enclosing vessel - and where each kind of break leads;
 *  - one spilled-pebble heap per region a break can open into (the outside
 *    of each of those boundaries): a matrix node and a kernel node, seeded
 *    at 1 kg so dT/dt is defined, joined by the same per-kilogram
 *    kernel-to-surface conductance the bed has;
 *  - the bed's own heat paths (kernels to matrix, bed to side reflector,
 *    bed to coolant) sized by the pebbles still in it, and its graphite
 *    oxidation by the pebbles still there to burn.
 *
 * Runs after all flow nodes exist (a vessel's building may come later in
 * the component list).
 */
function createPebbleSpillNodes(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    const coreComp = component as any;
    if (coreComp.fuelForm !== 'pebbles' || !(coreComp.fuelRodCount > 0)) continue;
    const grid = coreGrid(coreComp);
    const bedCellNodes = coreCells(grid).map(cell => {
      const matrix = state.thermalNodes.get(cell.matrixNodeId);
      const fuel = state.thermalNodes.get(cell.fuelNodeId);
      const kernelConn = state.thermalConnections.find(
        c => c.fromNodeId === cell.fuelNodeId && c.toNodeId === cell.matrixNodeId);
      if (!matrix || !fuel || !matrix.graphiteOxidation || !kernelConn) {
        throw new Error(`[Factory] Pebble core ${id}: matrix/kernel nodes of cell ` +
          `'${cell.matrixNodeId}' missing or unconnected - the spill pass runs after the core is built`);
      }
      return { cell, matrix, fuel, oxidation: matrix.graphiteOxidation, kernelConn };
    });
    // The bed as a whole: what a heap holding all of it would have. Every cell
    // is the same pebbles, so their intensive properties are any cell's.
    const sum = (f: (c: typeof bedCellNodes[number]) => number) => bedCellNodes.reduce((s, c) => s + f(c), 0);
    const { matrix, fuel } = bedCellNodes[0];
    const matrixMass = sum(c => c.matrix.mass), fuelMass = sum(c => c.fuel.mass);
    const bedSurface = sum(c => c.matrix.surfaceArea);
    const kernelConductance = sum(c => c.kernelConn.conductance);
    const coolantNodeId = component.type === 'reactorVessel'
      ? (coreComp.insideBarrelId || id)
      : id;
    const coolantNode = state.flowNodes.get(coolantNodeId);
    if (!coolantNode) {
      throw new Error(`[Factory] Pebble core ${id}: coolant node '${coolantNodeId}' does not exist`);
    }
    const pebbleGeo = corePebbleGeometry(component);

    // The bed's heat paths and its burning follow the pebbles still in it
    for (const c of bedCellNodes) {
      c.matrix.initialMass = c.matrix.mass;
      c.fuel.initialMass = c.fuel.mass;
      c.oxidation.fullMass = c.matrix.mass;
    }

    // Where in the bed the burning is: axial burn-off layers, and the
    // carbon share of the fuel-free shell every pebble's fuel sits behind.
    // Pebble designs from AVR through HTR-10 to the Xe-100 keep the same
    // 5 mm shell around the fuelled zone.
    const r = pebbleGeo.pebbleDiameter / 2;
    const SHELL = 0.005;
    if (!(r > SHELL)) {
      throw new Error(`[Factory] Pebble core ${id}: ${(2 * r * 1000).toFixed(0)} mm pebbles leave no ` +
        `room for a fuelled zone inside the standard 5 mm fuel-free shell`);
    }
    const pebbleVolumeEach = (Math.PI / 6) * Math.pow(pebbleGeo.pebbleDiameter, 3);
    const bulkDensity = (1 - PEBBLE_BED_VOID_FRACTION) *
      (matrixMass + fuelMass) / (pebbleGeo.pebbleCount * pebbleVolumeEach);
    const bedBottomElevation = coolantNode.elevation + (coreComp.coreBottomElevation ?? 0.5);
    // Ten layers over the bed, shared out among its levels. The gas a level's
    // cells breathe crosses the whole bed, whichever ring they are in.
    for (const c of bedCellNodes) {
      const zLo = grid.levelBounds[c.cell.level];
      const levelShare = grid.levelBounds[c.cell.level + 1] - zLo;
      c.oxidation.layers = {
        burnoff: new Array(Math.ceil(10 * levelShare)).fill(0),
        shellFraction: 1 - Math.pow((r - SHELL) / r, 3),
        bedHeight: pebbleGeo.activeHeight * levelShare,
        bedBottomElevation: bedBottomElevation + zLo * pebbleGeo.activeHeight,
        bedArea: (matrixMass + fuelMass) / bulkDensity / pebbleGeo.activeHeight,
        pebbleDiameter: pebbleGeo.pebbleDiameter,
      };
    }
    // Every heat path out of a cell shrinks with the pebbles left in it, the
    // ones between cells included: a bed that has run out conducts nothing.
    const matrixIds = new Set(bedCellNodes.map(c => c.matrix.id));
    for (const conn of state.thermalConnections) {
      if (matrixIds.has(conn.fromNodeId)) conn.scaleWithMassOf = conn.fromNodeId;
      else if (matrixIds.has(conn.toNodeId)) conn.scaleWithMassOf = conn.toNodeId;
    }
    for (const conn of state.convectionConnections) {
      if (matrixIds.has(conn.thermalNodeId)) conn.scaleWithMassOf = conn.thermalNodeId;
    }

    // Boundaries a pebble can leave through, innermost first, and the
    // region outside each. The chain stops at the first container that is
    // not a vessel (a building floor is where heaps land, not a way out).
    const boundaryNodeIds: string[] = [coolantNodeId];
    const regions: string[] = [];
    const chuteNodeIds: string[] = [];
    const chutes = pebbleChutesOf(component, plantState.connections, plantState.components);
    let comp: any = component;
    while (comp?.containedBy) {
      const container = plantState.components.get(comp.containedBy) as any;
      if (!container) break;
      // The ROOM the thing inside it stands in, not the container's primary
      // node - which for a building divided by floors is its bottom room.
      // Pebbles land in the room the vessel is in, and a heap built in the
      // wrong one makes PebbleSpill refuse the stage: it drains into the
      // cavity and finds a heap only in the ground level compartment.
      const regionId = containerNodeIdFor(comp, container, state);
      if (!state.flowNodes.has(regionId)) break;
      regions.push(regionId);
      if (container.type !== 'reactorVessel' && container.type !== 'vessel') break;
      // A chute of its own is the only way down out of the vessel
      if (chutes.length > 0) break;
      boundaryNodeIds.push(regionId);
      comp = container;
    }
    for (const { pipe } of chutes) {
      const container = pipe.containedBy ? plantState.components.get(pipe.containedBy) : undefined;
      const regionId = container ? containerNodeIdFor(pipe, container, state) : undefined;
      if (regionId === undefined || !state.flowNodes.has(regionId) || !state.flowNodes.has(pipe.id)) {
        console.warn(`[Factory] Defuel chute ${pipe.id} is not inside anything - pebbles cannot spill ` +
          `from it (a break in it has nowhere for them to land). Put it in a building.`);
        continue;
      }
      boundaryNodeIds.push(pipe.id);
      chuteNodeIds.push(pipe.id);
      if (!regions.includes(regionId)) regions.push(regionId);
    }
    if (regions.length === 0) {
      console.warn(`[Factory] Pebble core ${id} is not inside anything - pebble spill disabled ` +
        `(a break in it has nowhere for pebbles to land)`);
      continue;
    }

    const heaps: Array<{
      regionNodeId: string;
      shells: Array<{ matrixNodeId: string; fuelNodeId: string }>;
    }> = [];
    // kg of matrix PER SHELL, not per heap. The seed exists only because a
    // zero-mass node has no dT/dt, and arriving pebbles mix into it at
    // dT/dt = m_dot cp (T_in - T)/C - which gets stiffer the lighter the
    // receiving node is. Dividing one heap's seed across the shells made each
    // one N times lighter than the single lumped heap used to be, and a 1 kg
    // node taking 8 kg/s has a 0.1 s time constant that drags the whole
    // plant's timestep down with it. Per shell keeps each node's capacity
    // where it was before the heap was nodalised.
    const SEED = 1;
    const N = heapShellCount();
    for (const regionId of regions) {
      const region = state.flowNodes.get(regionId)!;
      const shells: Array<{ matrixNodeId: string; fuelNodeId: string }> = [];
      // The heap is a cone in nested shells, innermost first. Each one gets
      // the same share of the heap's mass (equal-volume divisions), so its
      // mass-scaled paths are the bed's scaled by that share.
      for (let i = 0; i < N; i++) {
        const share = heapShellScale(i, N) ** 3 -
          (i === 0 ? 0 : heapShellScale(i - 1, N) ** 3);
        const where = `${region.label || regionId}, shell ${i + 1}/${N}`;
        const heapId = `${id}-heap-${regionId}-s${i}`;
        const heapFuelId = `${heapId}-fuel`;
        state.thermalNodes.set(heapId, {
          id: heapId,
          label: `${component.label || 'Core'} spilled pebbles (${where})`,
          temperature: region.fluid.temperature,
          mass: SEED,
          // Reference for this shell's mass-scaled paths: a heap holding the
          // whole bed gives each shell its share of the bed's conductance
          initialMass: matrixMass * share,
          specificHeat: matrix.specificHeat,
          specificHeatModel: 'graphite',
          thermalConductivity: matrix.thermalConductivity,
          conductivityModel: matrix.conductivityModel,
          characteristicLength: matrix.characteristicLength,
          surfaceArea: bedSurface * share,
          heatGeneration: 0,
          maxTemperature: matrix.maxTemperature,
          graphiteOxidation: {
            ...bedCellNodes[0].oxidation,
            initialCarbonMass: sum(c => c.oxidation.initialCarbonMass) * share,
            burnoff: 0,
            // A heap is not a bed with an inlet at one end: the oxidant
            // arrives over its whole surface and is consumed within a
            // penetration depth, which the spill operator works out per
            // shell and writes into externalArea. The axial-layer machinery
            // does not apply.
            layers: undefined,
            associatedGasNode: regionId,
            fullMass: matrixMass * share,
            // This stays the GEOMETRIC pebble area of the shell. How much of
            // it the oxidant can actually reach is a property of the pile,
            // and the oxidation operator gets it from
            // heapOxidantReachFraction rather than from a number baked in
            // here.
            externalArea: sum(c => c.oxidation.externalArea) * share,
          },
          pebbleHeap: {
            regionNodeId: regionId,
            fuelNodeId: heapFuelId,
            sourceMatrixNodeId: matrix.id,
            shellIndex: i,
            shellCount: N,
          },
        });
        state.thermalNodes.set(heapFuelId, {
          id: heapFuelId,
          label: `${component.label || 'Core'} spilled pebble kernels (${where})`,
          temperature: region.fluid.temperature,
          // SEED is per SHELL, not per heap (see its declaration) - so no
          // `share` here: dividing it across the shells made each node N times
          // lighter than the lumped heap, and a 1 kg node taking 8 kg/s drags
          // the whole plant's timestep down.
          mass: SEED * fuelMass / matrixMass,
          // Spilled kernels are the same UO2 as the ones still in the core, so
          // they inherit its property models along with its scalars rather
          // than silently reverting to a frozen cp and k.
          specificHeat: fuel.specificHeat,
          specificHeatModel: fuel.specificHeatModel,
          thermalConductivity: fuel.thermalConductivity,
          conductivityModel: fuel.conductivityModel,
          characteristicLength: fuel.characteristicLength,
          surfaceArea: sum(c => c.fuel.surfaceArea) * share,
          heatGeneration: 0, // decay-heat share deposited by HeatGeneration
          maxTemperature: fuel.maxTemperature,
          meltingPoint: fuel.meltingPoint,
          latentHeatFusion: fuel.latentHeatFusion,
          // These particles age at the temperature THIS shell reaches, which
          // is not the core's once they are on the floor - so the shell needs
          // its own damage integral. It starts EMPTY of inventory and fills as
          // pebbles arrive: PebbleSpillOperator advects the fission products
          // out of the core with the kernels that carry them, and
          // FissionProductReleaseOperator treats a record of its own as a
          // ledger of its own, so a shell releases only what its own pebbles
          // brought with them.
          ...(fuel.fissionProducts?.trisoDefectFraction !== undefined ? {
            fissionProducts: {
              inventory: {},
              booth: BOOTH_GAP,
              associatedCoolantNode: regionId,
              trisoDefectFraction: fuel.fissionProducts.trisoDefectFraction,
              trisoKernel: fuel.fissionProducts.trisoKernel,
              trisoDamage: fuel.fissionProducts.trisoDamage ?? 0,
            },
          } : {}),
        });
        state.thermalConnections.push({
          id: `conduction-${heapId}-kernels`,
          fromNodeId: heapFuelId,
          toNodeId: heapId,
          conductance: kernelConductance * share,
          scaleWithMassOf: heapId,
        });
        // Spilled kernels keep their decay heat and outgas into the room they
        // landed in. Every shell is a release location, so a shell that runs
        // hot releases from its own pebbles.
        for (const c of bedCellNodes) {
          c.fuel.meltLocations = [...(c.fuel.meltLocations ?? []),
            { nodeId: heapFuelId, releaseTo: regionId }];
        }
        shells.push({ matrixNodeId: heapId, fuelNodeId: heapFuelId });
      }
      heaps.push({ regionNodeId: regionId, shells });
    }

    matrix.pebbleBed = {
      coreId: id,
      cells: bedCellNodes.map(c => ({ matrixNodeId: c.matrix.id, fuelNodeId: c.fuel.id })),
      pebbleDiameter: pebbleGeo.pebbleDiameter,
      bulkDensity,
      bedBottomElevation,
      bedHeight: pebbleGeo.activeHeight,
      boundaryNodeIds,
      chuteNodeIds,
      heaps,
    };
    console.log(`[Factory] Pebble spill: ${id} can drain through breaks in ${boundaryNodeIds.join(', ')} ` +
      `onto heaps in ${regions.join(', ')}`);
  }
}

// ============================================================================
// Burst/LOCA Support Functions
// ============================================================================

/**
 * Create the atmosphere boundary node: the outside air.
 *
 * It is AIR, not steam. The node used to be a kilogram-for-kilogram block of
 * water vapour at 1 atm, which is fine as long as nothing ever flows the
 * other way - a break only discharges - but it is not what anything opening
 * to the outside actually faces. Two things went wrong with the old
 * composition the moment a line was open in both directions:
 *
 *  - A vent (a spent-fuel pool's rim, a vault stack) sat with ~1 atm of
 *    steam on one side and a few kPa of steam under a column of air on the
 *    other, so the species gradient drove tonnes of water INTO the plant.
 *  - Every uncontained component's outer wall faces this node. Pure steam at
 *    1 atm has a 100 °C dew point, so bare metal anywhere below boiling was
 *    condensing "outdoor" steam onto itself.
 *
 * Standard sea-level air at 20 °C and 50% relative humidity: dry-air species
 * at their atmospheric fractions plus the water vapour actually in it. The
 * volume stays effectively infinite and the node is still a fixed boundary,
 * so nothing about it is ever integrated - the composition only decides what
 * comes back through a line that opens inward.
 */
/**
 * The air outside: 20 C, 1 atm, 50% relative humidity, as steam partial
 * pressure plus dry-air partial pressures (bar). The environment node is made
 * of this, and so is anything built open to it (a dry pump casing).
 */
/** Outside air when a plant states none (PlantState.ambient absent). */
export const DEFAULT_AMBIENT_K = 293.15;      // 20 C
export const DEFAULT_AMBIENT_RH = 0.5;
export const DEFAULT_WIND = 5;                // m/s at 10 m

export function ambientAir(
  ambient?: AmbientSettings,
): { temperature: number; steamPressure: number; ncg: NcgPartialPressures } {
  // The plant's own outside air when it states one (a level set on a cool
  // night), else the default. Everything that means "the outside" reads this
  // one function, so a tank seeded at the site's air temperature is in
  // equilibrium with the air its walls actually see.
  const T_AMBIENT = ambient?.temperature ?? DEFAULT_AMBIENT_K;
  const P_AMBIENT = 101325;             // Pa (1 atm total)
  const RELATIVE_HUMIDITY = ambient?.relativeHumidity ?? DEFAULT_AMBIENT_RH;
  if (!(T_AMBIENT > 0) || !Number.isFinite(T_AMBIENT)) {
    throw new Error(`[Factory] Ambient air temperature must be a positive number of kelvin, got ${T_AMBIENT}`);
  }
  if (!(RELATIVE_HUMIDITY >= 0 && RELATIVE_HUMIDITY <= 1)) {
    throw new Error(`[Factory] Ambient relative humidity must be between 0 and 1, got ${RELATIVE_HUMIDITY}`);
  }
  const P_steam = Water.saturationPressure(T_AMBIENT) * RELATIVE_HUMIDITY;
  const P_dryAir = P_AMBIENT - P_steam;
  // Dry-air mole fractions (N2 / O2 / Ar make up 99.96% of it), RENORMALISED
  // so the three of them carry all of the dry air. Taken raw they sum to
  // 0.9996 and the "1 atm" atmosphere came out 40 Pa short of 1 atm - a
  // standing head against every vented plant, which then rings its vent line
  // on the way to equilibrium. The trace species left out (CO2, Ne, ...) are
  // not modelled, so their share belongs to the three that are.
  const AIR_N2 = 0.7808, AIR_O2 = 0.2095, AIR_AR = 0.0093;
  const AIR_SUM = AIR_N2 + AIR_O2 + AIR_AR;
  return {
    temperature: T_AMBIENT,
    steamPressure: P_steam,
    ncg: {
      N2: (P_dryAir * AIR_N2 / AIR_SUM) / 1e5,
      O2: (P_dryAir * AIR_O2 / AIR_SUM) / 1e5,
      Ar: (P_dryAir * AIR_AR / AIR_SUM) / 1e5,
    },
  };
}

/**
 * Every pump or valve nozzle that has no line on it gets a connection to
 * whatever the component stands in, AT the nozzle (no head across it): the
 * container it was placed inside (a pit, a tank, the sea, a building), else
 * the open air. An open suction draws air, an open discharge pours onto the
 * ground under the component, where the surface-water operator turns it into
 * a puddle. The connection carries `openPort`, so the views can put its flow
 * arrow on the nozzle.
 *
 * A pump missing a line on either side does not start by itself, whatever
 * its design says - a pump with a nozzle in the air is one nobody has
 * finished installing - but it keeps its setpoint and can be started from
 * its panel. A valve with an open side still throttles what passes through
 * it: if nothing is piped to it at all, its throttle is on the open outlet.
 */
function openLoosePortsToSurroundings(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    if (component.type === 'pump') openLoosePumpPorts(id, component as PumpComponent, plantState, state);
    else if (component.type === 'valve') openLooseValvePorts(id, component as ValveComponent, plantState, state);
  }
}

/**
 * What an open nozzle of `component` faces: the outside air, or - for a
 * component standing INSIDE something - that container's fluid, at the
 * nozzle's own height in it. A container end is priced like any other
 * component end: its local elevation is measured from the container node's
 * own reference. `open` builds the connection and checks it faces what it
 * was meant to.
 */
function surroundingsOf(
  id: string,
  component: PlantComponent,
  nozzleElevation: (port: { position: { y: number } }) => number,
  plantState: PlantState,
  state: SimulationState
) {
  const kind = component.type;
  const container = component.containedBy ? plantState.components.get(component.containedBy) : undefined;
  let containerNodeId: string | null = null;
  if (component.containedBy) {
    if (!container) {
      throw new Error(`[Factory] ${kind} ${id} is contained by '${component.containedBy}', which is not in the plant.`);
    }
    containerNodeId = containerNodeIdFor(component, container, state);
    if (!state.flowNodes.has(containerNodeId!)) {
      throw new Error(`[Factory] ${kind} ${id} stands inside '${container.id}' (${container.type}) with an open ` +
        `nozzle, but '${container.id}' has no single fluid node ('${containerNodeId}') for that nozzle to open ` +
        `into. Connect a line to the ${kind}, or place it in a tank, vessel, pool or building.`);
    }
  }
  const base = state.flowNodes.get(id)?.elevation ?? absoluteBase(component);
  const faceOf = (port: { position: { y: number } }): { componentId: string; portId: string; elevation?: number } => {
    if (!containerNodeId) return { componentId: ENVIRONMENT_NODE_ID, portId: 'environment' };
    const containerRef = state.flowNodes.get(containerNodeId)!.elevation ?? absoluteBase(container!);
    return {
      componentId: container!.id, portId: `${id}-open-nozzle`,
      elevation: base + nozzleElevation(port) - containerRef,
    };
  };
  const facing = containerNodeId ? `inside ${container!.label || container!.id}` : 'the air';

  /** Build and add the connection opening `portId`; returns its flow id. */
  const open = (connection: Connection, portId: string, what: string): string => {
    const flowConnection = createFlowConnectionFromPlantConnection(connection, plantState, state);
    if (!flowConnection) {
      throw new Error(`[Factory] Could not open ${kind} ${id}'s ${what} to ${facing}`);
    }
    const faced = connection.fromComponentId === id ? flowConnection.toNodeId : flowConnection.fromNodeId;
    if (containerNodeId && faced !== containerNodeId) {
      throw new Error(`[Factory] ${kind} ${id}'s open ${what} was meant to face '${containerNodeId}', the node of ` +
        `the '${container!.id}' it stands in, but the line was built to '${faced}'.`);
    }
    // Two open nozzles of one component into one surrounding would share the
    // default id; so could a nozzle opened beside a plant connection that
    // runs to the same place. The suffix keeps every flow path addressable.
    if (state.flowConnections.some(c => c.id === flowConnection.id)) {
      flowConnection.id = `${flowConnection.id}-open-${portId}`;
    }
    flowConnection.openPort = { componentId: id, portId };
    state.flowConnections.push(flowConnection);
    return flowConnection.id;
  };
  return { container, facing, faceOf, open };
}

function openLoosePumpPorts(id: string, pump: PumpComponent, plantState: PlantState, state: SimulationState): void {
  const pumpState = state.components.pumps.get(id);
  if (!pumpState) return;
  const inletPort = pump.ports[0];
  const outletPort = pump.ports[1];
  if (!inletPort || !outletPort) return;
  // By component, not by port id: the connection pass above resolves a
  // pump's lines the same way (a line INTO the pump is its suction, a line
  // OUT of it its discharge - runsAgainstPump has already refused the
  // other orientation), and test plants do not always name ports.
  const hasInlet = plantState.connections.some(c => c.toComponentId === id);
  const hasOutlet = plantState.connections.some(c => c.fromComponentId === id);
  if (hasInlet && hasOutlet) return;

  // The nozzle's height on the machine, exactly as a real line would be
  // pinned to it (height/2 - port.y, see hasPinnedPortElevations)
  const nozzleElevation = (port: { position: { y: number } }) => pumpVisualHeight(pump) / 2 - port.position.y;
  const nozzleArea = Math.PI * Math.pow((pump.diameter || 0.3) / 2, 2);
  const { container, facing, faceOf, open } = surroundingsOf(id, pump, nozzleElevation, plantState, state);

  if (container) pumpState.openInto = container.label || container.id;
  if (!hasOutlet) {
    const face = faceOf(outletPort);
    const flowId = open({
      fromComponentId: id, fromPortId: outletPort.id,
      toComponentId: face.componentId, toPortId: face.portId,
      fromElevation: nozzleElevation(outletPort),
      ...(face.elevation !== undefined ? { toElevation: face.elevation } : {}),
      flowArea: nozzleArea, length: 1, resistanceCoeff: 1,   // an open nozzle: one exit loss
    } as Connection, outletPort.id, 'discharge');
    pumpState.openOutlet = true;
    if (!pumpState.connectedFlowPath) pumpState.connectedFlowPath = flowId;
  }
  if (!hasInlet) {
    const face = faceOf(inletPort);
    open({
      fromComponentId: face.componentId, fromPortId: face.portId,
      toComponentId: id, toPortId: inletPort.id,
      ...(face.elevation !== undefined ? { fromElevation: face.elevation } : {}),
      toElevation: nozzleElevation(inletPort),
      flowArea: nozzleArea, length: 1, resistanceCoeff: 1,   // an open bell: one entry loss
    } as Connection, inletPort.id, 'suction');
    pumpState.openInlet = true;
  }
  if (pumpState.running) {
    console.info(`[Factory] Pump ${id} has ${!hasInlet && !hasOutlet ? 'no lines' : !hasInlet ? 'no suction line' : 'no discharge line'}: ` +
      `built stopped (its open nozzle faces ${facing}). Start it from its panel to run it anyway.`);
    pumpState.running = false;
    pumpState.effectiveSpeed = 0;
  }
}

/**
 * A valve's unpiped sides open to its surroundings. Its first port is the
 * side flow enters by (a check valve's inlet), the second the side it leaves
 * by: an open first port draws from the surroundings, an open second port
 * delivers to them. A port counts as piped when a plant connection names it;
 * a connection naming neither port (old test plants) is taken by its
 * orientation - a line INTO the valve is on its first port.
 */
function openLooseValvePorts(id: string, valve: ValveComponent, plantState: PlantState, state: SimulationState): void {
  const [inletPort, outletPort] = valve.ports ?? [];
  if (!inletPort || !outletPort) return;
  const lines = plantState.connections.filter(c => c.fromComponentId === id || c.toComponentId === id);
  if (lines.length >= 2) return;
  const namesPort = (c: Connection, portId: string) =>
    (c.fromComponentId === id && c.fromPortId === portId) || (c.toComponentId === id && c.toPortId === portId);
  const piped = (portId: string, orientationSide: 'to' | 'from') => lines.some(c =>
    namesPort(c, portId) ||
    (!namesPort(c, inletPort.id) && !namesPort(c, outletPort.id) &&
      (orientationSide === 'to' ? c.toComponentId === id : c.fromComponentId === id)));
  const inletPiped = piped(inletPort.id, 'to');
  const outletPiped = piped(outletPort.id, 'from');
  if (inletPiped && outletPiped) return;

  const nozzleElevation = (port: { position: { y: number } }) => valveVisualHeight(valve) / 2 - port.position.y;
  const nozzleArea = Math.PI * Math.pow((valve.diameter || 0.2) / 2, 2);
  const { facing, faceOf, open } = surroundingsOf(id, valve, nozzleElevation, plantState, state);

  let outletFlowId: string | undefined;
  let inletFlowId: string | undefined;
  if (!outletPiped) {
    const face = faceOf(outletPort);
    outletFlowId = open({
      fromComponentId: id, fromPortId: outletPort.id,
      toComponentId: face.componentId, toPortId: face.portId,
      fromElevation: nozzleElevation(outletPort),
      ...(face.elevation !== undefined ? { toElevation: face.elevation } : {}),
      flowArea: nozzleArea, length: 1, resistanceCoeff: 1,   // an open nozzle: one exit loss
    } as Connection, outletPort.id, 'outlet');
  }
  if (!inletPiped) {
    const face = faceOf(inletPort);
    inletFlowId = open({
      fromComponentId: face.componentId, fromPortId: face.portId,
      toComponentId: id, toPortId: inletPort.id,
      ...(face.elevation !== undefined ? { fromElevation: face.elevation } : {}),
      toElevation: nozzleElevation(inletPort),
      flowArea: nozzleArea, length: 1, resistanceCoeff: 1,   // an open nozzle: one entry loss
    } as Connection, inletPort.id, 'inlet');
  }

  // The valve throttles ONE flow path (connectionRestriction). A piped side
  // already holds it; with nothing piped at all it goes on the open outlet -
  // a check valve then passes flow in by its inlet and out to the
  // surroundings, never back.
  const throttled = outletFlowId ?? inletFlowId!;
  const checkState = state.components.checkValves.get(id);
  if (checkState && !checkState.connectedFlowPath) checkState.connectedFlowPath = throttled;
  const valveState = state.components.valves.get(id);
  if (valveState && !valveState.connectedFlowPath) valveState.connectedFlowPath = throttled;
  console.info(`[Factory] Valve ${id} has ${inletPiped || outletPiped ? 'one side' : 'both sides'} ` +
    `open to ${facing} (nothing piped to ${inletPiped ? outletPort.id : outletPiped ? inletPort.id : 'either port'}).`);
}

/**
 * A pump built with `dischargeCheck` gets a check valve on each line its
 * head drives (see PumpComponent.dischargeCheck). It is the same passive
 * CheckValveState a check-valve component makes, keyed to the discharge
 * flow path, so the solver treats it exactly as one: forward flow above a
 * light cracking pressure, nothing backward. A stopped pump is then not a
 * siphon from whatever stands above it.
 *
 * The flap suits the machine: half a metre of water, or PUMP_FLAP_SHARE of the
 * pump's rated pressure rise where that is less. A fan's is then a backdraft
 * damper, where half a metre of water was more than it could ever open.
 */
const PUMP_FLAP_PRESSURE = 5e3;   // Pa
const PUMP_FLAP_SHARE = 0.03;     // an engineering guess: ~1 lb/ft2 on a containment fan

function fitPumpDischargeChecks(plantState: PlantState, state: SimulationState): void {
  for (const [id, component] of plantState.components) {
    if (component.type !== 'pump' || !(component as PumpComponent).dischargeCheck) continue;
    const pumpState = state.components.pumps.get(id);
    if (!pumpState?.connectedFlowPath) continue;
    if (!state.components.checkValves) state.components.checkValves = new Map();
    // What it is there to move: what it holds, or what stands at its suction
    // if that is heavier (a dry water pump is built full of air)
    let duty = nodeBulkDensity(state.flowNodes.get(id)!);
    for (const conn of state.flowConnections) {
      const source = conn.toNodeId === id ? state.flowNodes.get(conn.fromNodeId) : undefined;
      if (source) duty = Math.max(duty, drawAtEnd(source, conn, true, pumpState.ratedFlow).rho);
    }
    const crackingPressure = Math.min(PUMP_FLAP_PRESSURE, PUMP_FLAP_SHARE * duty * 9.81 * pumpState.ratedHead);
    for (const [i, path] of pumpDischargePaths(pumpState).entries()) {
      const cvId = i === 0 ? `${id}-discharge-check` : `${id}-discharge-check-${i + 1}`;
      state.components.checkValves.set(cvId, {
        id: cvId,
        connectedFlowPath: path,
        crackingPressure,
      });
    }
  }
}

function createAtmosphereNode(): FlowNode {
  const volume = 1e12;                  // Effectively infinite
  const air = ambientAir(buildAmbient);
  return {
    id: ENVIRONMENT_NODE_ID,
    label: 'Atmosphere',
    fluid: createFluidState(air.temperature, air.steamPressure, 'vapor', 1, volume, air.ncg),
    volume,
    hydraulicDiameter: 100,
    flowArea: 1e6,
    elevation: ENVIRONMENT_REFERENCE_ELEVATION,
    isBoundary: true,                // Fixed boundary - state never updated by physics
  };
}

/**
 * Collapse pressure (Pa) of a cylindrical shell under external pressure.
 *
 * Elastic buckling first, in the two regimes the ASME UG-28 charts are
 * built on:
 *   long (n = 2 ovalling, no help from the ends):
 *     P_long  = 2 E (t/D)^3 / (1 - nu^2)
 *   short (the ends hold it round; Windenburg-Trilling, length L):
 *     P_short = 2.42 E (t/D)^2.5 / ((1 - nu^2)^0.75 (L/D - 0.45 (t/D)^0.5))
 * A shell buckles in whichever mode its length allows it to reach, so it
 * holds max(P_long, P_short): P_short falls below P_long past the critical
 * length (~1.1 D sqrt(D/t)), where the n = 2 mode takes over. A shell short
 * enough that the Windenburg-Trilling denominator vanishes is a ring, which
 * does not buckle elastically at all.
 *
 * Then the wall yields: no shell holds more than the external pressure that
 * puts its hoop stress at yield, P_yield = 2 t S_y / D_o.
 *
 * Without the length a 16 m x 2.5 m storage tank (L/D 0.16) was charged the
 * long-cylinder 0.13 bar and imploded under a pump's suction - real ones of
 * that shape are ten times stiffer, and fail by their roofs and vents.
 *
 * Scaled by the same strength factor as the wall's burst pressure (a weak
 * wall is weak both ways). `length` absent = treat as long.
 *
 * THE TWO BRANCHES ARE RETURNED SEPARATELY, and that is the point of this
 * shape. They do not weaken with temperature the same way:
 *   - the elastic branch scales with Young's modulus, so it derates on
 *     EN 1993-1-2's k_E,theta;
 *   - the yield branch scales with the yield strength, so it derates on
 *     k_y,theta.
 * For carbon steel at 700 C those are 0.13 and 0.23. Neither is the ULTIMATE
 * ratio, which is what the single combined number used to be multiplied by -
 * so a hot duct under external pressure was being derated by a curve that
 * belongs to neither of its own failure modes. The caller keeps both and the
 * burst operator takes the minimum AT TEMPERATURE, which also means the
 * governing mode can change as the wall heats up.
 *
 * E and nu are per-material now (MaterialCreepData.elasticModulus /
 * poissonRatio) rather than a hard-coded 200 GPa "for steel", which was
 * inconsistent with this function's own material argument: Alloy 800H is
 * 196 GPa and its Poisson's ratio is 0.339, not 0.3.
 */
function wallCollapseBranches(
  diameter: number,       // m - inner diameter
  thickness: number,      // m - wall thickness
  strengthFactor: number, // the wall's log-normal strength draw (median 1)
  material: StructuralMaterial,
  length?: number         // m - unsupported length between heads/stiffeners
): { elastic: number; yield: number } {
  const m = MATERIALS[material];
  const E = m.elasticModulus;
  const nu = m.poissonRatio;

  const pElastic = shellBucklingPressure(E, nu, diameter, thickness, length);
  const pYield = 2 * thickness * m.yieldMPa * 1e6 / (diameter + 2 * thickness);
  return { elastic: pElastic * strengthFactor, yield: pYield * strengthFactor };
}

/**
 * The three collapse fields a BurstState carries, from one wall's geometry:
 * the room-temperature minimum (which is what `collapsePressure` has always
 * meant, so displays and saved states keep working) plus the two branches it
 * is the minimum of.
 */
function collapseFields(
  diameter: number,
  thickness: number,
  strengthFactor: number,
  material: StructuralMaterial,
  length?: number
): {
  collapsePressure: number;
  collapseElasticPressure: number;
  collapseYieldPressure: number;
} {
  const b = wallCollapseBranches(diameter, thickness, strengthFactor, material, length);
  return {
    collapsePressure: Math.min(b.elastic, b.yield),
    collapseElasticPressure: b.elastic,
    collapseYieldPressure: b.yield,
  };
}

/** One draw of a wall's strength factor (median 1, log-normal). */
function drawStrengthFactor(): number {
  // Box-Muller; 1 - u keeps the log argument in (0, 1]
  const u1 = 1 - simulationRandom();
  const u2 = simulationRandom();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.exp(STRENGTH_SCATTER_SIGMA_LN * z);
}

/**
 * Burst pressure of a cylindrical wall (Pa): where the hoop stress at the
 * outer fibre, P*D_o/(2t), reaches the material's ultimate strength. The
 * outer diameter makes this the standard (slightly conservative) Barlow
 * burst form, and keeps a thick wall from being credited with more than
 * its metal.
 */
function wallBurstPressure(
  innerDiameter: number, thickness: number,
  material: StructuralMaterial, strengthFactor: number
): number {
  const sigmaU = MATERIALS[material].ultimateMPa * 1e6 * strengthFactor;
  return 2 * thickness * sigmaU / (innerDiameter + 2 * thickness);
}

/**
 * The design pressure (bar) a component's wall is sized for: its own rating
 * where it has one; otherwise derived, or undefined when it has no flow node
 * to hold pressure (it then gets no burst state and no sized wall).
 *
 * The wall thermal nodes and the burst states both call this, so an unrated
 * component is sized for the same pressure it will burst against. `warn`
 * prints the missing-rating complaint (once - from the burst pass).
 */
function componentRatingBar(
  compId: string,
  component: PlantComponent,
  state: SimulationState,
  warn: boolean
): number | undefined {
  const own = (component as any).pressureRating;
  if (own > 0) return own;
  // A fluid-holding component with no rating would silently get NO burst
  // state - an unbreakable component, which violates the model. Derive a
  // SERVICE rating (1.5x margin, the turbine creator's convention) and
  // complain loudly so the gap gets an explicit rating eventually.
  // Service pressure, not initial pressure: a feedwater pump filled with
  // condensate at 0.05 bar runs at suction + rated head; a check valve
  // holds whatever its neighbors run at.
  //
  // Core barrels are special: the vessel is the full pressure boundary,
  // but the barrel shell itself can still fail across the core-to-
  // downcomer differential (its containerId, so gauge is dP across the
  // shell). Its rating is what its ACTUAL wall is good for under its code -
  // normally dP is a couple of bar of flow resistance and the margin is
  // huge, but a paper-thin barrel, a blocked/isolated barrel, or a steam
  // explosion in the core can let go. No warning: this is by design,
  // not a data gap.
  if (component.type === 'coreBarrel') {
    const comp = component as any;
    const t = comp.thickness ?? comp.barrelThickness ?? 0.05;
    const D = comp.innerDiameter ?? 3;
    const S = designStress(resolveMaterial(comp.material), designCodeFor(comp.nqa1));
    const barlowBar = (2 * S * t) / D / 1e5;
    if (!(barlowBar > 0)) return undefined;
    return Math.round(barlowBar * 10) / 10;
  }
  const simNodeId = (component as any).simNodeId || compId;
  const node = state.flowNodes.get(simNodeId);
  if (!node || node.isBoundary) return undefined;
  const comp = component as any;
  // Turbines rate their casing for the DESIGN inlet, not whatever live
  // pressure the write-back left in inletFluid (a tripped turbine at
  // condenser pressure must not rebuild with a condenser-rated casing)
  let refPressure = comp.designInletPressure ?? comp.inletFluid?.pressure ?? node.fluid.pressure;
  if (component.type === 'pump' && comp.ratedHead) {
    const machine = state.components.pumps.get(simNodeId);
    refPressure += machine?.pumpType === 'compressor'
      // the most it can make of the gas it holds, at rated speed
      ? compressorHead({ ...machine, effectiveSpeed: 1 }, node, machine.ratedInletDensity!, 0).shutoff
      : 1000 * 9.81 * comp.ratedHead; // conservative liquid head
  }
  // static components (valves etc.): must hold the neighbors' pressure too
  for (const conn of state.flowConnections) {
    if (conn.fromNodeId !== simNodeId && conn.toNodeId !== simNodeId) continue;
    const otherId = conn.fromNodeId === simNodeId ? conn.toNodeId : conn.fromNodeId;
    const other = state.flowNodes.get(otherId);
    if (other && !other.isBoundary) refPressure = Math.max(refPressure, other.fluid.pressure);
  }
  const derived = Math.max(6, Math.ceil((1.5 * refPressure / 1e5) / 5) * 5);
  if (warn) {
    console.warn(
      `[Factory] ⚠ '${compId}' (${component.type}) has no pressureRating - it would be ` +
      `UNBREAKABLE. Deriving ${derived} bar (1.5x service pressure) so it can ` +
      `burst like everything else. Give it an explicit rating to silence this.`
    );
  }
  return derived;
}

/**
 * Initialize burst states for all pressurized components.
 *
 * A pressure RATING is a design pressure, the way the codes use the word: it
 * sizes the wall by Section III or Section VIII (wall-sizing.ts, via
 * componentWall). What breaks the wall is the wall itself - burst where its
 * hoop stress reaches the material's ultimate strength (times a log-normal
 * strength scatter), and creep at the stress ratio P/P_burst, which is then
 * a true sigma/sigma_u. A Section III component at its rating sits at ~1/3
 * of ultimate: the margin the codes exist to provide, and the reason a
 * healthy plant at design conditions has a creep life of years, not hours.
 *
 * This used to burst at the rating itself times a 0-40% one-sided margin,
 * while the wall it described had been sized to carry that rating at 138
 * MPa. Creep then charged every component as if it were ~3.7x more highly
 * stressed than its own wall said - a 304H valve at 82% of its rating and
 * 565 C lasted a day.
 *
 * Collapse pressure = calculated from geometry (buckling under external pressure).
 */
function initializeBurstStates(
  plantState: PlantState,
  state: SimulationState
): void {
  state.burstStates = new Map();
  state.burstConfig = { ...DEFAULT_BURST_CONFIG };
  state.atmosphereRelease = { totalMass: 0, totalEnergy: 0, steamMass: 0, liquidMass: 0 };
  state.environmentalRelease = emptyGasComposition();

  for (const [compId, component] of plantState.components) {
    // An ice bed has no wall of its own to break: it is a space between the
    // containment shell and the crane wall, open to both rooms through doors
    // that cannot hold more than a few millibar
    if (component.type === 'iceCondenser') continue;
    const pressureRating = componentRatingBar(compId, component, state, true);
    if (pressureRating === undefined) continue;

    const designPressure = pressureRating * 1e5;  // bar to Pa
    const strengthFactor = drawStrengthFactor();
    // Structural material sets the ultimate strength and the creep-rupture
    // correlation (materials.ts)
    const material = resolveMaterial((component as any).material);
    // A component not described as a cylinder (turbine casing, condenser...)
    // still has the wall its rating sizes: in the thin-wall limit it bursts
    // at the rating times ultimate over the code's allowable - ~3x under
    // Section III, ~4x under Section VIII (welded, E = 0.85).
    const code = designCodeFor((component as any).nqa1);
    const ratedWallBurst = designPressure * MATERIALS[material].ultimateMPa * 1e6 * strengthFactor /
      (designStress(material, code) * jointEfficiency(code, 'welded'));

    // Special handling for heat exchangers (tube + shell sides)
    if (component.type === 'heatExchanger') {
      const hx = component as any;

      // Shell side burst state
      const shellNodeId = `${compId}-shell`;
      if (state.flowNodes.has(shellNodeId)) {
        const shellNode = state.flowNodes.get(shellNodeId)!;
        // The same shell wall the wall thermal node is built from
        const { innerDiameter: shellDiameter, thickness: shellThickness, length: shellLength } = hxShellWall(hx);
        const shellCollapse = collapseFields(
          shellDiameter, shellThickness, strengthFactor, material, shellLength);

        state.burstStates.set(shellNodeId, {
          nodeId: shellNodeId,
          boundaryId: shellNodeId,
          componentId: compId,
          componentLabel: `${component.label || 'HX'} (shell)`,
          designPressure: (hx.shellPressureRating ?? pressureRating) * 1e5,
          burstPressure: wallBurstPressure(shellDiameter, shellThickness, material, strengthFactor),
          ...shellCollapse,
          strengthFactor,
          material,
          isBurst: false,
          currentBreakFraction: 0,
          breakSizeSeed: simulationRandom() * 10000,
          wallThickness: shellThickness,
          wallInnerDiameter: shellDiameter,
          wallLength: shellLength,
          // hxShellWall takes the longer dimension as the axis
          wallIsVertical: (hx.height || 1) >= (hx.width || 1),
        });
        // The shell is the boundary against whatever holds the exchanger: it
        // is gauged against, and breaks into, the container (an OTSG inside
        // its pressure vessel vents into the vessel, not out of doors). No
        // container = the open air.
        if (!shellNode.containerId && component.containedBy) {
          const containerComp = plantState.components.get(component.containedBy);
          const containerNodeId = containerComp
            ? ((containerComp as any).simNodeId || component.containedBy)
            : undefined;
          if (containerNodeId && state.flowNodes.has(containerNodeId)) {
            shellNode.containerId = containerNodeId;
          }
        }
      }

      // Tube side burst state (uses gauge pressure vs shell) - one per bundle,
      // each with its own margin and its own metal, so bundles fail
      // independently the way separate tube bundles physically do.
      const tubePressureRating = hx.tubePressureRating || hx.pressureRating || pressureRating;
      const tubeDesignPressure = tubePressureRating * 1e5;

      // For HX tubes, use tubeOD or default to 19mm (3/4" standard)
      const tubeOD = hx.tubeOD || 0.019;
      const nBundles = hxBundleCount(hx);

      for (let b = 0; b < nBundles; b++) {
        const tubeNodeId = hxTubeNodeId(compId, b);
        if (!state.flowNodes.has(tubeNodeId)) continue;
        // The bundle's tubes are each a wall with a strength of its own
        // (tube-strength.ts). What bursts first is the weakest of them, so
        // that is the tube this boundary's thresholds describe; the draw
        // decides where in its slot of the distribution it falls.
        const tubeCount = Math.round(hx.tubeCount / nBundles);
        if (!(tubeCount >= 1)) {
          throw new Error(`[Factory] ${compId}: ${hx.tubeCount} tubes in ${nBundles} bundle(s) ` +
            `leaves a bundle with no tube to burst`);
        }
        const tubeStrengthOffset = fractionWeakerThan(drawStrengthFactor());
        const tubeStrength = tubeStrengthFactor(1, tubeCount, tubeStrengthOffset);
        // The same wall hxTubeBore cuts the bore from: tubeOD is the OUTER
        // diameter, so the bore is what is left inside two walls
        const tubeThickness = hxTubeWall(hx, tubeOD);
        const tubeBurstPressure = wallBurstPressure(
          tubeOD - 2 * tubeThickness, tubeThickness, material, tubeStrength);
        const tubeCollapse = collapseFields(
          tubeOD - 2 * tubeThickness, tubeThickness, tubeStrength, material);
        // Name this bundle's metal explicitly. The generic `${id}-tubes`
        // fallback in the burst operator cannot pick the right one when there
        // are several - and finds nothing at all for a moving-boundary bundle,
        // whose metal is split into axial zones. The steam-end zone runs
        // hottest - it faces the incoming hot stream and has no boiling to
        // hold it near T_sat once the tube dries - so it is the one that
        // governs creep rupture.
        const metalId = hxTubeMetalId(compId, b);
        const zoneIds = state.flowNodes.get(tubeNodeId)?.otsg?.metalNodeIds;
        const sectioned = state.flowNodes.get(tubeNodeId)?.sections !== undefined;
        const wallNodeId = state.thermalNodes.has(metalId) ? metalId
          : zoneIds && zoneIds.length > 0 ? zoneIds[zoneIds.length - 1]
          : undefined;
        state.burstStates.set(tubeNodeId, {
          nodeId: tubeNodeId,
          boundaryId: tubeNodeId,
          componentId: compId,
          componentLabel: nBundles > 1
            ? `${component.label || 'HX'} (bundle ${b + 1} tubes)`
            : `${component.label || 'HX'} (tubes)`,
          designPressure: tubeDesignPressure,
          burstPressure: tubeBurstPressure,
          ...tubeCollapse,
          strengthFactor: tubeStrength,
          material,
          wallNodeId,
          ...(sectioned ? { wallNodeIds: Array.from({ length: EXCHANGER_ZONES }, (_, k) => hxTubeZoneId(compId, b, k)) } : {}),
          isBurst: false,
          currentBreakFraction: 0,
          breakSizeSeed: simulationRandom() * 10000,
          wallThickness: tubeThickness,
          wallInnerDiameter: tubeOD - 2 * tubeThickness,
          wallLength: hxTubeLength(hx),
          tubeCount,
          tubeStrengthOffset,
          isTubeSide: true,
          shellNodeId,  // Tube bursts go to shell (gauge pressure comparison)
        });
      }
      continue;
    }

    // Cross-vessels are two nested pressure boundaries, exactly like an HX's
    // shell and tubes, and need the same split. Previously only the inner pipe
    // got a burst state (via the generic simNodeId path) and the ANNULUS got
    // none at all - an unbreakable node holding full system pressure.
    //
    // Which boundary holds what matters as much as the split. The OUTER SHELL
    // is the boundary against containment and takes the full gauge; the INNER
    // LINER is submerged in the annulus and only ever sees the small
    // inner-to-annulus differential, so its load is that difference, not
    // system pressure. Rating it against containment (the old behavior) put a
    // 750 C liner under ~74 bar of imaginary hoop stress. Its strength comes
    // from its own Barlow geometry rather than the component's rating, which
    // describes the shell - the same treatment core barrels get, and for the
    // same reason: a thin inner shell CAN fail across its differential (or
    // buckle inward if the annulus is over-pressurized), just not at the
    // pressure boundary's rating.
    if (component.type === 'crossVessel') {
      const cv = component as any;
      const annulusNodeId = `${compId}-annulus`;
      const innerNodeId = `${compId}-inner`;

      // Containment linkage, which the generic path below would otherwise do:
      // the shell breaks out into whatever the duct runs through, the liner
      // breaks into the annulus around it.
      const annulusNode = state.flowNodes.get(annulusNodeId);
      const innerNode = state.flowNodes.get(innerNodeId);
      if (annulusNode && component.containedBy) {
        const containerComp = plantState.components.get(component.containedBy);
        const containerNodeId = containerComp
          ? ((containerComp as any).simNodeId || component.containedBy)
          : undefined;
        if (containerNodeId && state.flowNodes.has(containerNodeId)) {
          annulusNode.containerId = containerNodeId;
        }
      }
      if (innerNode && annulusNode) innerNode.containerId = annulusNodeId;

      // Outer shell: the pressure boundary. Rating, geometry and creep metal
      // all describe the shell, which the cold annulus keeps near core-inlet
      // temperature.
      if (state.flowNodes.has(annulusNodeId)) {
        state.burstStates.set(annulusNodeId, {
          nodeId: annulusNodeId,
          boundaryId: annulusNodeId,
          componentId: compId,
          componentLabel: `${component.label || 'Cross-Vessel'} (outer shell)`,
          designPressure,
          burstPressure: wallBurstPressure(
            cv.outerDiameter - 2 * cv.wallThickness, cv.wallThickness, material, strengthFactor),
          ...collapseFields(
            cv.outerDiameter - 2 * cv.wallThickness, cv.wallThickness, strengthFactor, material, cv.length),
          strengthFactor,
          material,
          isBurst: false,
          currentBreakFraction: 0,
          breakSizeSeed: simulationRandom() * 10000,
          wallNodeId: `${compId}-shell-wall`,
          wallThickness: cv.wallThickness,
          wallInnerDiameter: cv.outerDiameter - 2 * cv.wallThickness,
          wallLength: cv.length,
        });
      }

      // Inner liner: differential boundary against the annulus, running at
      // hot-leg temperature. Barlow from its own wall.
      if (state.flowNodes.has(innerNodeId)) {
        const linerDesign = (2 * designStress(material, code) * cv.innerWallThickness) / cv.innerDiameter;
        const linerStrength = drawStrengthFactor();
        state.burstStates.set(innerNodeId, {
          nodeId: innerNodeId,
          boundaryId: innerNodeId,
          componentId: compId,
          componentLabel: `${component.label || 'Cross-Vessel'} (inner liner)`,
          designPressure: linerDesign,
          burstPressure: wallBurstPressure(
            cv.innerDiameter, cv.innerWallThickness, material, linerStrength),
          ...collapseFields(
            cv.innerDiameter, cv.innerWallThickness, linerStrength, material, cv.length),
          strengthFactor: linerStrength,
          material,
          isBurst: false,
          currentBreakFraction: 0,
          breakSizeSeed: simulationRandom() * 10000,
          isNestedBoundary: true,
          shellNodeId: annulusNodeId,  // gauge is inner-vs-annulus
          wallNodeId: `${compId}-wall`,
          wallThickness: cv.innerWallThickness,
          wallInnerDiameter: cv.innerDiameter,
          wallLength: cv.length,
        });
      }
      continue;
    }

    // Standard component with single node
    // A building divided by floors needs one burst state per ROOM: each has
    // its own pressure and its own exterior faces. Everything else has one.
    const burstRooms = component.type === 'building'
      ? buildingRoomsOf(component)
      : [undefined];
    for (const burstRoom of burstRooms) {
    const simNodeId = burstRoom
      ? `${compId}${burstRoom.suffix}`
      : ((component as any).simNodeId || compId);
    if (state.flowNodes.has(simNodeId)) {
      const flowNode = state.flowNodes.get(simNodeId)!;

      // Calculate collapse pressure from geometry
      const wall = componentWall(component, pressureRating);
      let burstPressure = wall
        ? wallBurstPressure(wall.innerDiameter, wall.thickness, material, strengthFactor)
        : ratedWallBurst;
      let wallIsRebar = false;
      let burstFace: string | undefined;
      let roundWall: { elastic: number; yield: number } | undefined;
      let tornShell: Pick<BurstState, 'wallThickness' | 'wallInnerDiameter' | 'wallLength' | 'wallIsVertical'> = {};
      let neighbourFaces: BurstState['neighbourFaces'];
      if (component.type === 'building') {
        // Its steel at ultimate, in the form it is built in (rebar or plate),
        // and WHICH FACE gives way first - on a structure whose faces differ
        // that is usually not the one a player would guess, so it is said out
        // loud and carried on the burst state for the rupture event. A
        // building is not a pressure vessel: wallBurstPressure above would
        // have read the single-material hoop formula, which a composite
        // cracked-section wall is not.
        //
        // For a ROOM, the spec is that room's own: its height, and its
        // ceiling excluded when that ceiling is a slab shared with the room
        // above. A shared slab is nobody's exterior face - it carries the
        // difference between the two rooms, not either one's gauge pressure -
        // so leaving it out is the only honest thing until the burst check
        // can judge a face against a named neighbour. The consequence is
        // stated out loud below: a slab currently cannot fail.
        const baseSpec = buildingSpecOf(component);
        const spec = burstRoom && burstRoom.suffix
          ? {
            ...baseSpec,
            height: burstRoom.height,
            internalFaces: burstRoom.slabAbove ? ['roof'] : [],
          }
          : baseSpec;
        // The THICKNESS comes from the whole building - it is the building's
        // wall, and a room does not get a thinner one for being short - while
        // the SPAN comes from the room, through `spec`. Sizing the wall from
        // the room's own geometry would cancel the effect being modelled: a
        // short room would derive a thinner wall, and come out as strong as a
        // tall one with a long span.
        const walls = buildingWalls(baseSpec, pressureRating);
        const first = buildingBurstFace(spec, walls, strengthFactor);
        burstPressure = first.pressure;
        burstFace = first.mode === "membrane" ? first.face : `${first.face} (${first.mode})`;
        // The slab above this room, judged on the DIFFERENCE across it rather
        // than against the outdoors, and declared only by the room below so a
        // pair do not each fail half of it. Its strength is a flat panel's, on
        // the slab's own thickness over the building's plan - which is the span
        // a floor slab actually has.
        if (burstRoom?.slabAbove && burstRoom.slabAbove.thickness > 0) {
          const plan = buildingSpecOf(component);
          const slabOnly = floorSlabStrength(
            { ...plan, height: burstRoom.height }, walls, burstRoom.slabAbove.thickness, strengthFactor);
          const above = buildingRoomsOf(component)
            .find(r => r.index === burstRoom.slabAbove!.neighbourIndex)!;
          // The panel calculation above takes its load to be all gas pressure,
          // so the slab's own weight is not in it yet. Only the slab: what
          // stands on it, and water pooled on it, are not counted.
          const ownWeight = buildingWallDensity(plan.steelFraction) * 9.81 * burstRoom.slabAbove.thickness;
          if (ownWeight > slabOnly.pressure) {
            console.warn(
              `[Factory] ${simNodeId}: its ceiling slab CANNOT HOLD ITSELF UP and will fall as soon ` +
              `as the simulation runs. ${burstRoom.slabAbove.thickness} m of it weighs ` +
              `${(ownWeight / 1e5).toFixed(2)} bar and it carries ${(slabOnly.pressure / 1e5).toFixed(2)} ` +
              `bar across this plan, which it spans wall to wall: no columns or beams are modelled. ` +
              `Make it thicker, give it more steel, or make the building narrower.`);
          }
          neighbourFaces = [{
            name: 'ceiling slab',
            neighbourNodeId: `${compId}${above.suffix}`,
            threshold: slabOnly.pressure,
            ownWeight,
            area: (plan.shape === 'rectangle')
              ? (plan.width ?? 40) * (plan.length ?? 40)
              : Math.PI * ((plan.diameter ?? 40) / 2) ** 2,
          }];
        }
        if (spec.faceThickness || (burstRoom && burstRoom.suffix)) {
          console.log(
            `[Factory] ${simNodeId}: its ${burstFace} is the face that goes first, at ` +
            `${(burstPressure / 1e5).toFixed(2)} bar gauge ` +
            `(${(burstPressure / 6894.76).toFixed(0)} psig)` +
            (neighbourFaces
              ? `; its ${burstFace === 'roof' ? '' : ''}ceiling slab goes at ` +
                `${((neighbourFaces[0].threshold + neighbourFaces[0].ownWeight) / 1e5).toFixed(2)} bar ` +
                `ACROSS it from below, ` +
                `${((neighbourFaces[0].threshold - neighbourFaces[0].ownWeight) / 1e5).toFixed(2)} bar from ` +
                `above (its own weight is ${(neighbourFaces[0].ownWeight / 1e5).toFixed(2)} bar)`
              : ''));
        }
        // Which hot-strength curve this wall weakens along: reinforcing bar
        // has its own, and no MATERIALS entry to carry it
        wallIsRebar = (spec.steelForm ?? 'rebar') === 'rebar';
        // Pushed in, a round wall or its dome buckles or is crushed
        if (spec.shape !== 'rectangle') {
          const pushed = roundBuildingCollapse(spec, walls);
          roundWall = { elastic: pushed.elastic * strengthFactor, yield: pushed.yield * strengthFactor };
        }
        // A round steel shell is a thin vessel, and once split it tears like
        // one. Concrete's bars, and a flat panel, do not run a crack that way,
        // nor does this know a tear in the dome.
        if (!wallIsRebar && burstFace === 'shell') {
          tornShell = {
            wallThickness: spec.steelFraction * walls.wall, wallInnerDiameter: spec.diameter ?? 40,
            wallLength: spec.height, wallIsVertical: true,
          };
        }
      }
      if (component.type === 'pool' && ((component as PoolComponent).coverThickness ?? 0) > 0) {
        const pool = component as PoolComponent;
        const face = poolCoverFace(state, compId, pool.side ?? 12, pool.coverThickness!, component.label || compId);
        neighbourFaces = [face];
        console.log(`[Factory] ${compId}: its cover weighs ${(face.ownWeight / 1e3).toFixed(1)} kPa and carries ` +
          `${(face.threshold / 1e3).toFixed(0)} kPa cold, on steel ${(face.bars!.depth * 1000).toFixed(0)} mm above its underside`);
      }
      // Buckling cannot be computed without t/D - that is not a modelling
      // choice, it is what the Windenburg-Trilling and long-cylinder forms are
      // made of - so a component the factory could not size a wall for keeps
      // the old "half the burst pressure" stand-in. What it does NOT keep is
      // silence: this is a guess sitting in the middle of a model that derives
      // everything else about a pressure boundary, and a run where a component
      // implodes should show in its own log which component was holding a
      // guessed threshold.
      //
      // The same guess goes in BOTH branches, so the hot threshold becomes
      // 0.5 * P_burst * min(k_E, k_y) - the more conservative of the two
      // retention curves, which is the right posture for a number we have just
      // admitted we cannot calculate.
      let collapse: {
        collapsePressure: number;
        collapseElasticPressure: number;
        collapseYieldPressure: number;
      };
      if (wall) {
        collapse = collapseFields(
          wall.innerDiameter, wall.thickness, strengthFactor, material, wall.length);
      } else if (roundWall) {
        collapse = {
          collapsePressure: Math.min(roundWall.elastic, roundWall.yield),
          collapseElasticPressure: roundWall.elastic,
          collapseYieldPressure: roundWall.yield,
        };
      } else {
        const guess = burstPressure * 0.5;
        collapse = {
          collapsePressure: guess,
          collapseElasticPressure: guess,
          collapseYieldPressure: guess,
        };
        console.warn(
          `[Factory] ${compId} (${component.label || component.type}): COLLAPSE pressure is a ` +
          `STAND-IN - half its burst pressure, ${(guess / 1e5).toFixed(2)} bar - and not a ` +
          `buckling calculation. Both buckling formulas need t/D, and componentWall could not ` +
          `describe this component as a cylindrical shell: a rectangular building, a turbine ` +
          `casing and a condenser shell genuinely are not ones, and for those this is as good ` +
          `as the model gets. If it IS a cylinder, give it a diameter and either a wall ` +
          `thickness or a pressure rating to size one from, and it will get a real number. ` +
          `Said out loud because every other pressure-boundary threshold in this plant is ` +
          `derived and this one is a guess.`);
      }

      const burstState: BurstState = {
        nodeId: simNodeId,
        boundaryId: simNodeId,
        componentId: compId,
        componentLabel: component.label || component.type,
        designPressure,
        burstPressure,
        ...collapse,
        strengthFactor,
        material,
        ...(wallIsRebar ? { wallIsRebar: true } : {}),
        ...(burstFace ? { burstFace } : {}),
        ...(neighbourFaces ? { neighbourFaces } : {}),
        isBurst: false,
        currentBreakFraction: 0,
        breakSizeSeed: simulationRandom() * 10000,
        // The wall's geometry, for the flap-opening model. Only where a wall
        // was sized: without it the break falls back to the overpressure
        // interpolation (burst-operator.ts breakFractionFor).
        ...(wall ? {
          wallThickness: wall.thickness,
          wallInnerDiameter: wall.innerDiameter,
          wallLength: wall.length,
          wallIsVertical: component.type === 'tank' || component.type === 'separator' || component.type === 'jetPump' || component.type === 'vessel' ||
            component.type === 'reactorVessel' || component.type === 'coreBarrel',
        } : tornShell),
      };

      // For pipes, breakLocation will be set on burst
      if (component.type === 'pipe') {
        burstState.breakLocation = undefined;
      }

      state.burstStates.set(simNodeId, burstState);

      // Ensure containerId is set for proper gauge pressure calculation
      // If component has containedBy, link the flow node to its container
      if (component.containedBy) {
        const containerComp = plantState.components.get(component.containedBy);
        if (containerComp) {
          const containerNodeId = containerNodeIdFor(component, containerComp, state);
          if (state.flowNodes.has(containerNodeId)) {
            flowNode.containerId = containerNodeId;
          }
        }
      }
    }
    }
  }

  // Lower heads that melt can lie in
  for (const id of state.thermalNodes.keys()) {
    if (!id.endsWith('-lowerhead')) continue;
    const vesselId = id.slice(0, -'-lowerhead'.length), wall = state.burstStates.get(vesselId);
    const vessel = plantState.components.get(vesselId) as ReactorVesselComponent;
    if (!wall) {
      // (no pressure rating: nothing about it can fail)
      if (vessel.bottomPenetrations) throw new Error(`[Factory] ${vesselId} has bottom penetrations and no pressure rating to hold them to.`);
      continue;
    }
    state.burstStates.set(lowerHeadBoundaryId(vesselId), lowerHeadBoundary(
      wall, vessel.bottomPenetrations ?? 0, vessel.bottomPenetrationDiameter ?? DEFAULT_PENETRATION_DIAMETER));
  }

  console.log(`[Factory] Initialized ${state.burstStates.size} burst states`);
}
