// Construction manager for creating and managing components in construction mode

import { rodBankProblem } from './rod-bank-editor';
import { fuelFromDialog, fuelProblem } from '../simulation/fuel-makeup';
import type { RodBank } from '../simulation/types';
import {
  DEFAULT_PUMP_MOTOR_ELEVATION,
  PlantState,
  PlantComponent,
  TankComponent,
  PipeComponent,
  PumpComponent,
  VesselComponent,
  ReactorVesselComponent,
  CoreBarrelComponent,
  ValveComponent,
  HeatExchangerComponent,
  TurbineGeneratorComponent,
  TurbineDrivenPumpComponent,
  CondenserComponent,
  ControllerComponent,
  SwitchyardComponent,
  WarehouseComponent,
  CrossVesselComponent,
  Connection,
  Port,
  Point,
  Fluid,
  ExtractionPort,
  waterBodyOf,
  turbineExtractionSlots,
  extractionSlotField,
  extractionSlotPortId
} from '../types';
import { ComponentConfig } from './component-config';
import { parseStockLines } from './component-properties';
import { clearPowerReferences } from './electrical-wiring';
import { connectionFlowArea } from './unstated-connection';
import { ELECTRICAL_PART_TYPES } from '../simulation/electrical-rules';
import {
  chargeForComponent, chargeForPipe, checkCharge, spend, refund,
  refundDeletedComponent, storedTypeForPaletteKey, describeStock,
} from '../game/stock';
import { getComponentVisualHeight } from '../render/components';
import { getComponentSize, getDefaultComponentSize } from '../render/component-size';
import { pumpBoreForFlow } from './component-presets';
import {
  portSide, Side, connectionRoute, findFreeEndJoins, routeLength, pipeRoute, simplifyRoute,
} from '../render/grid-geometry';
import { buildGhost } from '../game/build-queue';
import { terrainHeightAt } from '../simulation/terrain';
import { coolantById } from '../simulation/coolant';
import { amongRods, cannotHold, fillWith, liquidsClash, portCoolant, portFluid, refillCircuit, startingConditions } from '../simulation/plant-coolants';
import { EM_EFFICIENCY } from '../simulation/operators/pump-curve';
import { ambientAir, DEFAULT_FORM_LOSS } from '../simulation/factory';
import { ratedSteamFlowFor } from '../simulation/turbine-expansion';
import { pipeSegmentCount } from './pipe-rules';
import { connectionLengthRefusal } from './connection-length';
import { sliceRoute } from '../render/grid-geometry';
import { saturationTemperature, saturationPressure } from '../simulation/water-properties';
import {
  calculateState,
  saturatedLiquidDensity,
  saturatedVaporDensity,
  saturatedLiquidEnergy,
  saturatedVaporEnergy,
  saturatedLiquidEnthalpy,
  saturatedVaporEnthalpy
} from '../simulation/water-properties-v4';

// Minimum steam pressure to ensure water stays liquid (not ice)
// At 1°C (274.15 K), saturation pressure is about 657 Pa (0.00657 bar)
// We use 1°C as minimum to give some margin above freezing
const MIN_STEAM_PRESSURE_PA = saturationPressure(274.15); // ~657 Pa
import {
  emptyGasComposition,
  ALL_GAS_SPECIES,
  GasSpecies
} from '../simulation/gas-properties';
import { IceCondenserComponent, RecombinerComponent, PidControllerConfig, JetPumpComponent, SeparatorComponent } from '../types';
import { jetPumpAreas, jetPumpBankWidth, jetPumpPorts } from '../jet-pump-geometry';
import { separatorBankWidth, separatorPorts } from '../separator-geometry';
import { iceCondenserPorts, iceCondenserSizes } from '../ice-condenser-geometry';
import { recombinerBank, RECOMBINER_HEIGHT } from '../recombiner-geometry';
import { iceCondenserFields, iceCondenserProps } from './component-properties';
import { hxBundleSuffix, hxBundleCount } from '../simulation/hx-bundles';
import { orientConnectionByPumpPorts } from './connection-orientation';
import { hxIsVertical, hasPinnedPortElevations } from './component-properties';
import { hxShellSideVolume } from '../simulation/hx-bundles';
import { DEFAULT_TRISO_DEFECT_FRACTION, DEFAULT_TRISO_KERNEL } from '../simulation/triso';
import { sealingOf } from '../simulation/building-leakage';
import { DEFAULT_STACK_HEIGHT } from '../simulation/building-exhaust';
import { designWallThickness, hxTubeWall, crossVesselWalls, crossVesselInsulation, buildingSpecOf, buildingRatingForWall, DEFAULT_BASEMAT_THICKNESS } from '../simulation/wall-sizing';
import { buildingRooms, parseElevationList, floorThicknessFor } from '../simulation/building-rooms';
import { DEFAULT_MATERIAL } from '../simulation/materials';
import { ROUGHNESS_COMMERCIAL_STEEL } from '../simulation/pipe-friction';
import { reactorBarrelExtent, reactorVolumes, barrelHeightFromGaps } from '../reactor-geometry';

/**
 * Translate PID controller dialog properties (per-kind setpoint fields in
 * display units, stroke time, % limits) into the SI PidControllerConfig the
 * simulation factory consumes. Shared by create and edit paths.
 */
export function buildPidConfigFromProps(props: Record<string, any>): PidControllerConfig {
  const sensorKind = props.sensorKind as PidControllerConfig['sensor']['kind'];
  let sensorTarget = '';
  let setpoint = 0;
  switch (sensorKind) {
    case 'node-level':
      sensorTarget = props.sensorNode || '';
      setpoint = props.setpointLevel ?? 5;
      break;
    case 'node-pressure':
      sensorTarget = props.sensorNode || '';
      setpoint = (props.setpointPressure ?? 60) * 1e5; // bar to Pa
      break;
    case 'node-temperature':
      sensorTarget = props.sensorNode || '';
      setpoint = (props.setpointTemperature ?? 300) + 273.15; // C to K
      break;
    case 'connection-flow':
      sensorTarget = props.sensorConnection || '';
      setpoint = props.setpointFlow ?? 500;
      break;
    case 'reactor-power':
      sensorTarget = '';
      setpoint = (props.setpointPower ?? 100) / 100; // % to fraction of nominal
      break;
    default:
      throw new Error(`[Construction] Unknown PID sensor kind '${sensorKind}'`);
  }

  const actuatorKind = props.actuatorKind as PidControllerConfig['actuator']['kind'];
  let actuatorTarget = '';
  let min = 0;
  let max = 1;
  switch (actuatorKind) {
    case 'valve-position':
      actuatorTarget = props.actuatorValve || '';
      min = (props.outputMinPct ?? 0) / 100;
      max = (props.outputMaxPct ?? 100) / 100;
      break;
    case 'pump-speed':
      actuatorTarget = props.actuatorPump || '';
      min = (props.outputMinPct ?? 0) / 100;
      max = (props.outputMaxPct ?? 100) / 100;
      break;
    case 'governor-valve':
      actuatorTarget = props.actuatorTurbine || '';
      min = (props.outputMinPct ?? 0) / 100;
      max = (props.outputMaxPct ?? 100) / 100;
      break;
    case 'heater-power':
      actuatorTarget = props.actuatorHeaterNode || '';
      min = 0;
      max = (props.heaterCapacityMW ?? 2) * 1e6; // MW to W
      break;
    case 'control-rods':
      actuatorTarget = '';
      min = 0;
      max = 1;
      break;
    default:
      throw new Error(`[Construction] Unknown PID actuator kind '${actuatorKind}'`);
  }

  const strokeTime = Math.max(1, props.strokeTime ?? 20);
  const rateLimit = (max - min) / strokeTime;

  return {
    sensor: { kind: sensorKind, targetId: sensorTarget },
    setpoint,
    actuator: { kind: actuatorKind, targetId: actuatorTarget, min, max, rateLimit },
    aggressiveness: props.aggressiveness ?? 1,
    invert: props.invert || undefined,
    powerLimit: actuatorKind === 'control-rods' ? (props.powerLimitPct ?? 100) / 100 : undefined,
  };
}

/**
 * Every port of a heat exchanger, tube side and shell side.
 *
 * Physical considerations:
 * - U-tube vertical: tube sheet at bottom, so both tube nozzles sit on the
 *   bottom plenum; shell nozzles on the side and on the U-bend bulge
 * - Straight/helical vertical: tube sheets at both ends, so the tube side
 *   runs bottom to top; shell on the sides
 * - Horizontal: the same logic rotated 90 degrees
 *
 * With more than one tube bundle in the shell, each bundle gets its OWN pair
 * of tube nozzles, spaced across the shell in the same slots the renderer
 * draws the bundles into, so a nozzle always sits on the bundle it opens
 * into. The first bundle keeps the unsuffixed port IDs a single-bundle
 * exchanger has always had (see hxBundleSuffix), so adding a bundle never
 * invalidates a connection already drawn into the original one.
 */
export function heatExchangerPorts(opts: {
  id: string;
  isVertical: boolean;
  hxType: string;
  shellDiameter: number;
  shellLength: number;
  plenumLength: number;
  bundleCount: number;
}): Port[] {
  const { id, isVertical, hxType, shellDiameter, shellLength, plenumLength } = opts;
  const bundleCount = Math.max(1, Math.round(opts.bundleCount));
  const halfW = (isVertical ? shellDiameter : shellLength) / 2;
  const halfH = (isVertical ? shellLength : shellDiameter) / 2;
  // Heat exchangers are passive - flow direction is determined by physics.
  // Port names indicate typical flow direction but all are bidirectional.
  const bulgeRadius = shellDiameter / 2; // Semi-circular bulge matching shell diameter

  // Center of bundle b across the shell's transverse dimension, and the half
  // width of the slot it occupies (which is what spaces a U-tube's two plenum
  // nozzles inside its own slot).
  const transverseHalf = isVertical ? halfW : halfH;
  const slotHalf = transverseHalf / bundleCount;
  const bundleCenter = (b: number) => -transverseHalf + (2 * b + 1) * slotHalf;
  // U-tube nozzle offset: ±30% of the shell half-width for a single bundle
  // (unchanged), ±60% of the slot half-width once bundles subdivide it.
  const uTubeOffset = bundleCount > 1 ? slotHalf * 0.6 : transverseHalf * 0.3;
  // The header is drawn as a semi-ellipse (radius slotHalf across the shell,
  // plenumLength along it), so off its axis the surface is shallower than the
  // tip: sit a U-tube's nozzles ON that surface rather than out in the air
  // where the tip would be.
  const uTubeDepth = plenumLength * Math.sqrt(1 - (uTubeOffset / slotHalf) ** 2);

  const ports: Port[] = [];
  for (let b = 0; b < bundleCount; b++) {
    const c = bundleCenter(b);
    const sfx = hxBundleSuffix(b);
    if (isVertical) {
      if (hxType === 'utube') {
        ports.push(
          { id: `${id}-tube-1${sfx}`, position: { x: c - uTubeOffset, y: halfH + uTubeDepth }, direction: 'both' },
          { id: `${id}-tube-2${sfx}`, position: { x: c + uTubeOffset, y: halfH + uTubeDepth }, direction: 'both' },
        );
      } else {
        ports.push(
          { id: `${id}-tube-bottom${sfx}`, position: { x: c, y: halfH + plenumLength }, direction: 'both' },
          { id: `${id}-tube-top${sfx}`, position: { x: c, y: -halfH - plenumLength }, direction: 'both' },
        );
      }
    } else {
      if (hxType === 'utube') {
        ports.push(
          { id: `${id}-tube-1${sfx}`, position: { x: -halfW - uTubeDepth, y: c - uTubeOffset }, direction: 'both' },
          { id: `${id}-tube-2${sfx}`, position: { x: -halfW - uTubeDepth, y: c + uTubeOffset }, direction: 'both' },
        );
      } else {
        ports.push(
          { id: `${id}-tube-left${sfx}`, position: { x: -halfW - plenumLength, y: c }, direction: 'both' },
          { id: `${id}-tube-right${sfx}`, position: { x: halfW + plenumLength, y: c }, direction: 'both' },
        );
      }
    }
  }

  // Shell-side ports: one pair for the whole shell, wherever the bundles sit
  if (isVertical) {
    ports.push(
      { id: `${id}-shell-1`, position: { x: -halfW, y: halfH * 0.3 }, direction: 'both' },
      hxType === 'utube'
        ? { id: `${id}-shell-2`, position: { x: 0, y: -halfH - bulgeRadius }, direction: 'both' }  // Top center of bulge
        : { id: `${id}-shell-2`, position: { x: halfW, y: -halfH * 0.3 }, direction: 'both' },
    );
  } else {
    ports.push(
      hxType === 'utube'
        ? { id: `${id}-shell-1`, position: { x: -halfW * 0.3, y: halfH }, direction: 'both' }
        : { id: `${id}-shell-1`, position: { x: -halfW * 0.3, y: -halfH }, direction: 'both' },
      hxType === 'utube'
        ? { id: `${id}-shell-2`, position: { x: halfW + bulgeRadius, y: 0 }, direction: 'both' }  // Right center of bulge
        : { id: `${id}-shell-2`, position: { x: halfW * 0.3, y: halfH }, direction: 'both' },
    );
  }
  return ports;
}

/** Whether a dialog gas fill (partial pressures, bar) holds any gas. */
function gasFilled(ncg: Record<string, number> | undefined): boolean {
  return !!ncg && Object.values(ncg).some(bar => bar > 0);
}

/**
 * Give one side of an exchanger its gas fill. A side that had no gas and now
 * gets some becomes dry gas; one that already held gas keeps its state, so an
 * edit that only repeats what the dialog showed changes nothing.
 */
function setHxGasFill(
  hx: HeatExchangerComponent, side: 'initialNcg' | 'shellInitialNcg',
  ncg: Record<string, number> | undefined, before?: Record<string, number>,
): void {
  if (!ncg) return;
  (hx as any)[side] = ncg;
  if (!gasFilled(ncg) || gasFilled(before)) return;
  const dry: Fluid = { temperature: 500, pressure: MIN_STEAM_PRESSURE_PA, phase: 'vapor', quality: 1, flowRate: 0 };
  if (side === 'initialNcg') { hx.primaryFluid = { ...dry }; (hx as any).tubeFluid = { ...dry }; }
  else { hx.secondaryFluid = { ...dry }; (hx as any).shellFluid = { ...dry }; }
}

/** What a core of rods is made of besides its fuel, from its dialog. */
function rodMaterials(props: Record<string, any>): { cladMaterial: string; steelFraction: number; reflectorSteel?: number; gapFill?: 'sodium' } {
  const steel = props.cladMaterial === 'stainless-steel';
  return {
    cladMaterial: props.cladMaterial ?? 'zircaloy', steelFraction: (props.steelPct ?? 0) / 100,
    reflectorSteel: steel && props.reflectorSteelPct !== undefined ? props.reflectorSteelPct / 100 : undefined,
    gapFill: steel && props.gapFill === 'sodium' ? 'sodium' : undefined,
  };
}

const CUT_NEEDS_BARREL = 'Only a core in a reactor vessel can be cut into levels and rings. Set both to 1, or put it in a reactor vessel.';

/** What measures the coolant of a core (controllers, trip logic), and at which level of it. */
export function coreReaders(plant: PlantState, core: string): Array<{ label: string; level: number }> {
  const found: Array<{ label: string; level: number }> = [];
  const look = (x: unknown, levels: Set<number>): void => {
    if (!x || typeof x !== 'object') return;
    for (const [key, v] of Object.entries(x)) {
      if (key !== 'targetId') look(v, levels);
      else if (v === core) levels.add(1);
      else if (typeof v === 'string' && v.startsWith(`${core}-z`)) levels.add(Number(v.slice(core.length + 2)));
    }
  };
  for (const [id, c] of plant.components) {
    const levels = new Set<number>();
    look(c, levels);
    for (const level of levels) found.push({ label: c.label || id, level });
  }
  return found;
}

export class ConstructionManager {
  private plantState: PlantState;
  private nextComponentId: number = 1;
  /**
   * Why the last build was refused, when it was the warehouse that refused
   * it, or the length asked for could not span the two ends. The manager is headless, so it cannot raise the notification itself;
   * main.ts takes the message and shows it instead of a generic failure.
   */
  private lastRefusal: string | null = null;

  /** The reason the last create* call returned null/false, if it was refused by rule. */
  takeRefusal(): string | null {
    const reason = this.lastRefusal;
    this.lastRefusal = null;
    return reason;
  }

  constructor(plantState: PlantState) {
    this.plantState = plantState;

    // Clear existing components to start fresh
    this.clearAll();
  }

  clearAll(): void {
    this.plantState.components.clear();
    this.plantState.connections = [];
    this.nextComponentId = 1;
  }

  createComponent(config: ComponentConfig): string | null {
    // The warehouse decides whether this part exists to be placed. Checked
    // BEFORE anything is built and spent only once the component is really
    // in the plant, so a refused or failed placement costs nothing.
    const storedType = storedTypeForPaletteKey(config.type);
    const stockCharge = chargeForComponent(
      storedType,
      config.design,
      storedType === 'pipe' ? (config.properties?.length as number | undefined) : undefined);
    const affordable = checkCharge(this.plantState, stockCharge);
    if (!affordable.ok) {
      this.lastRefusal = affordable.reason;
      console.warn(`[Construction] ${affordable.reason}`);
      return null;
    }
    this.lastRefusal = null;

    const id = this.generateComponentId(config.type);
    const { x, y } = config.position;  // These are already world coordinates
    const props = config.properties;

    // Position is already in world coordinates from the canvas
    const worldX = x;
    const worldY = y;

    // Create default fluid state
    // If initial level < 100%, the component is two-phase (liquid + vapor space)
    const fillLevel = props.initialLevel !== undefined ? props.initialLevel / 100 : 1;
    const isTwoPhase = fillLevel > 0 && fillLevel < 1;
    // 0% water level means a pure vapor/gas fill (e.g. a helium-cooled
    // vessel); the factory keys gas initialization off phase === 'vapor'
    const isVapor = fillLevel <= 0;
    // For two-phase, quality represents fraction of vapor by mass
    // Low fill level with small vapor space = low quality (mostly liquid by mass)
    const defaultQuality = isVapor ? 1 : isTwoPhase ? Math.max(0.01, (1 - fillLevel) * 0.1) : 0;
    const T = props.initialTemperature ? props.initialTemperature + 273.15 : 300;
    // Steam pressure - ensure minimum to keep water above freezing
    // Use ?? to allow 0 as a valid value (it will be clamped to minimum)
    const requestedPressure = (props.initialPressure ?? 150) * 100000; // bar to Pa, default 150 bar
    const steamPressure = Math.max(requestedPressure, MIN_STEAM_PRESSURE_PA);
    const defaultFluid: Fluid = {
      temperature: T,
      pressure: steamPressure,
      // The pressure above is the STEAM partial (the factory adds any NCG on
      // top); the renderer must not subtract the gas from it a second time.
      steamPressure,
      phase: isVapor ? 'vapor' : isTwoPhase ? 'two-phase' : 'liquid',
      quality: defaultQuality,
      flowRate: 0
    };

    if (props.coolant) fillWith(defaultFluid, props.coolant);

    // Process NCG if specified - convert partial pressures to moles
    // NCG moles are stored on the fluid, but we need the actual component volume
    // to correctly recover partial pressure later: P = nRT/V
    // Volume is set below after we know the component's actual volume
    if (props.initialNcg && typeof props.initialNcg === 'object') {
      const ncgPressures = props.initialNcg as Record<string, number>;
      const hasNcg = Object.values(ncgPressures).some(p => p > 0);
      if (hasNcg) {
        const ncg = emptyGasComposition();
        // Use actual component volume for correct P = nRT/V recovery
        // For tanks/vessels, props.volume is in m³; default to 10 m³ if not specified
        const V = props.volume || 10; // m³
        const R = 8.314; // J/(mol·K)
        for (const species of ALL_GAS_SPECIES) {
          const P_bar = ncgPressures[species];
          if (P_bar && P_bar > 0) {
            const P_Pa = P_bar * 1e5;
            ncg[species as GasSpecies] = (P_Pa * V) / (R * T);
          }
        }
        defaultFluid.ncg = ncg;
        // Set volume on fluid for rendering NCG calculations
        defaultFluid.volume = V;
      }
    }

    // Create standard bidirectional ports for passive components (pipes, condensers)
    // Flow direction is determined by physics, not by the component
    const bidirectionalPorts: Port[] = [
      {
        id: `${id}-left`,
        position: { x: -0.5, y: 0 },
        direction: 'both'
      },
      {
        id: `${id}-right`,
        position: { x: 0.5, y: 0 },
        direction: 'both'
      }
    ];

    // Directional ports for active components (pumps, turbines) where flow has a defined direction
    const directionalPorts: Port[] = [
      {
        id: `${id}-inlet`,
        position: { x: -0.5, y: 0 },
        direction: 'in'
      },
      {
        id: `${id}-outlet`,
        position: { x: 0.5, y: 0 },
        direction: 'out'
      }
    ];

    switch (config.type) {
      case 'tank': {
        // Calculate diameter from cylindrical volume: V = π * r² * h
        // r = sqrt(V / (π * h)), diameter = 2 * r
        const width = 2 * Math.sqrt(props.volume / (Math.PI * props.height));
        const halfWidth = width / 2;
        const halfHeight = props.height / 2;

        // Create 4 ports at center of each side
        const tankPorts: Port[] = [
          {
            id: `${id}-top`,
            position: { x: 0, y: -halfHeight },  // Top center
            direction: 'both'
          },
          {
            id: `${id}-bottom`,
            position: { x: 0, y: halfHeight },   // Bottom center
            direction: 'both'
          },
          {
            id: `${id}-left`,
            position: { x: -halfWidth, y: 0 },   // Left center
            direction: 'both'
          },
          {
            id: `${id}-right`,
            position: { x: halfWidth, y: 0 },    // Right center
            direction: 'both'
          },
          // The other two side nozzles, at the SAME height as left/right (a
          // front-view y of 0, i.e. a stored connection elevation of
          // height/2). They point at and away from the viewer, so their
          // front-view position is the centreline and they have to name the
          // plan side they stand on - see Port.planSide.
          {
            id: `${id}-north`,
            position: { x: 0, y: 0 },
            direction: 'both',
            planSide: 'N' as const,
          },
          {
            id: `${id}-south`,
            position: { x: 0, y: 0 },
            direction: 'both',
            planSide: 'S' as const,
          }
        ];

        const tank: TankComponent = {
          id,
          type: 'tank',
          label: props.name || 'Tank',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation || 0,
          width,
          height: props.height,
          fillLevel: props.initialLevel / 100,
          pressureRating: props.pressureRating,
          ports: tankPorts,
          fluid: defaultFluid
        };

        this.plantState.components.set(id, tank);
        (tank as any).nqa1 = props.nqa1 ?? false;
        if (props.twoRegions && !tank.fluid?.coolant) tank.twoRegions = true;
        // Store initialNcg for factory to use when creating simulation state
        if (props.initialNcg) {
          (tank as any).initialNcg = props.initialNcg;
        }
        break;
      }

      case 'recombiner': {
        const par: RecombinerComponent = {
          id, type: 'recombiner',
          label: props.name || 'Recombiner',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 2,
          size: props.size ?? 'large', units: Math.round(props.units ?? 1),
          width: 0, height: RECOMBINER_HEIGHT,
          ports: [],
        };
        par.width = recombinerBank(par).width;  // (throws, saying what is wrong with them)
        this.plantState.components.set(id, par);
        (par as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'ice-condenser': {
        const bed: IceCondenserComponent = {
          id, type: 'iceCondenser',
          label: props.name || 'Ice Condenser',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          ...iceCondenserFields(props),
          fillLevel: 0,
          ports: [],
        };
        iceCondenserSizes(bed);                 // throws, saying what does not fit
        bed.ports = iceCondenserPorts(bed);
        this.plantState.components.set(id, bed);
        (bed as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'jet-pump': {
        const shape = {
          units: Math.round(props.units), nozzleDiameter: props.nozzleDiameter, throatDiameter: props.throatDiameter,
          outletDiameter: props.outletDiameter, height: props.height,
          nozzleLoss: props.nozzleLoss, suctionLoss: props.suctionLoss, diffuserLoss: props.diffuserLoss,
          ringDiameter: props.ringDiameter ?? 0, ringAngle: props.ringAngle ?? 0,
        };
        jetPumpAreas({ id, ...shape });          // throws, saying what does not fit
        const jet: JetPumpComponent = {
          id, type: 'jetPump', label: props.name || 'Jet Pumps',
          position: { x: worldX, y: worldY }, rotation: 0, elevation: props.elevation ?? 0,
          ...shape, width: jetPumpBankWidth(shape),
          fillLevel: props.initialLevel / 100, pressureRating: props.pressureRating,
          ports: jetPumpPorts(id, shape), fluid: defaultFluid,
          ...(props.initialNcg ? { initialNcg: props.initialNcg } : {}),
        };
        this.plantState.components.set(id, jet);
        (jet as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'separator': {
        const units = Math.round(props.units);
        const width = separatorBankWidth(units, props.barrelDiameter);
        const separator: SeparatorComponent = {
          id,
          type: 'separator',
          label: props.name || 'Steam Separator',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          units,
          barrelDiameter: props.barrelDiameter,
          height: props.height,
          vaneAngle: props.vaneAngle,
          lossCoefficient: props.lossCoefficient,
          skimmerFraction: props.skimmerFraction,
          width,
          fillLevel: props.initialLevel / 100,
          pressureRating: props.pressureRating,
          ports: separatorPorts(id, width, props.height),
          fluid: defaultFluid,
          ...(props.initialNcg ? { initialNcg: props.initialNcg } : {}),
        };
        this.plantState.components.set(id, separator);
        (separator as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'pressurizer': {
        // Calculate diameter from cylindrical volume: V = π * r² * h
        const width = 2 * Math.sqrt(props.volume / (Math.PI * props.height));
        const halfWidth = width / 2;
        const halfHeight = props.height / 2;

        // Pressurizer typically has fewer connections
        const pressurizerPorts: Port[] = [
          {
            id: `${id}-surge`,
            position: { x: 0, y: halfHeight },   // Bottom center (surge line)
            direction: 'both'
          },
          {
            id: `${id}-spray`,
            position: { x: 0, y: -halfHeight },  // Top center (spray line)
            direction: 'in'
          },
          {
            id: `${id}-relief`,
            position: { x: halfWidth * 0.5, y: -halfHeight },  // Top side (relief valve)
            direction: 'out'
          }
        ];

        const pressurizer: TankComponent = {
          id,
          type: 'tank',
          label: props.name || 'Pressurizer',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 5, // Pressurizers are typically elevated
          width,
          height: props.height,
          fillLevel: props.initialLevel / 100,
          pressureRating: props.pressureRating,
          ports: pressurizerPorts,
          fluid: defaultFluid
        };

        this.plantState.components.set(id, pressurizer);
        (pressurizer as any).nqa1 = props.nqa1 ?? true;
        if (props.twoRegions ?? true) pressurizer.twoRegions = true;
        // Heater bank capacity in W (the simulation node reads heaterCapacity;
        // heaters start off until a controller or the operator drives them)
        (pressurizer as any).heaterCapacity = (props.heaterPower ?? 2) * 1e6;
        (pressurizer as any).sprayFlow = props.sprayFlow ?? 50; // kg/s
        if (props.initialNcg) {
          (pressurizer as any).initialNcg = props.initialNcg;
        }
        break;
      }

      case 'pipe': {
        // Build pipe-specific fluid state from user properties
        const pipePhase = props.initialPhase || 'liquid';
        const pipeQuality = pipePhase === 'two-phase' ? (props.initialQuality ?? 0.5) :
                           (pipePhase === 'vapor' ? 1 : 0);
        const pipeFluid: Fluid = {
          temperature: props.initialTemperature ? props.initialTemperature + 273.15 : 563.15, // default 290C in K
          pressure: (props.initialPressure ?? 150) * 100000, // bar to Pa, default 150 bar
          phase: pipePhase,
          quality: pipeQuality,
          flowRate: 0
        };
        if (props.coolant) fillWith(pipeFluid, props.coolant);

        // Calculate endpoint position based on length and elevation change
        // Pipe starts at position (worldX, worldY)
        const startElevation = props.elevation ?? 0;
        const elevationChange = props.elevationChange ?? 0; // Height change from inlet to outlet
        const endElevation = startElevation + elevationChange;

        // A pipe laid on the grid comes with the polyline it was drawn
        // along, and its two ENDS are that polyline's ends. A pipe from the
        // placement dialog states its far end as an offset from its start
        // (`endOffset`, plan metres) - it is then exactly as long as the
        // distance between its ends. Without either the pipe runs east from
        // its position for its length, as it always has.
        // (`position` is the pipe's INLET END either way, which is why the
        // grid places a pipe by cell rather than by footprint centre - see
        // GridView.snapPlacement.)
        const drawnRoute: Point[] | undefined =
          Array.isArray(props.route) && props.route.length >= 2
            ? (props.route as Point[]).map(p => ({ x: p.x, y: p.y }))
            : undefined;
        const endOffset = props.endOffset as Point | undefined;
        let pipeLength: number;
        if (endOffset) {
          if (drawnRoute) {
            throw new Error(`[Construction] Pipe '${id}' was given both a drawn route and an endOffset; ` +
              `its far end can only come from one of them`);
          }
          pipeLength = Math.hypot(endOffset.x, endOffset.y, elevationChange);
          if (!(pipeLength > 0)) {
            throw new Error(`[Construction] Pipe '${id}' has no length between its ends: endOffset ` +
              `${JSON.stringify(endOffset)}, rise ${elevationChange} m`);
          }
          if (props.length !== undefined && !(Math.abs(props.length - pipeLength) <= 1e-9 * pipeLength)) {
            throw new Error(`[Construction] Pipe '${id}' was given length ${props.length} m but its ends ` +
              `are ${pipeLength} m apart (endOffset ${JSON.stringify(endOffset)}, rise ${elevationChange} m)`);
          }
        } else {
          pipeLength = props.length || 5;
        }
        const startPoint: Point = drawnRoute ? drawnRoute[0] : { x: worldX, y: worldY };
        const endPoint: Point = drawnRoute
          ? drawnRoute[drawnRoute.length - 1]
          : endOffset
            ? { x: worldX + endOffset.x, y: worldY + endOffset.y }
            : { x: worldX + pipeLength, y: worldY };

        // Pipe ports at each end - pipe is drawn from x=0 to x=length (left edge at origin)
        const pipePorts: Port[] = [
          {
            id: `${id}-left`,
            position: { x: 0, y: 0 },
            direction: 'both'
          },
          {
            id: `${id}-right`,
            position: { x: pipeLength, y: 0 },
            direction: 'both'
          }
        ];

        const pipe: PipeComponent = {
          id,
          type: 'pipe',
          label: props.name || 'Pipe',
          position: { x: startPoint.x, y: startPoint.y },
          elevation: startElevation,
          rotation: 0,
          diameter: props.diameter,
          // The wall the dialog shows: sized from the rating, code and
          // material (wall-sizing.ts), so the metal that heats and bursts is
          // the one the player picked
          thickness: designWallThickness({
            pressureBar: props.pressureRating ?? 155, diameter: props.diameter, measuredOn: 'inner',
            form: 'seamless', nqa1: props.nqa1 ?? false, material: props.material,
            label: props.name || 'Pipe',
          }),
          length: pipeLength,
          // End position: the drawn route's far end, or +X from the start
          endPosition: { x: endPoint.x, y: endPoint.y },
          endElevation: endElevation,
          ...(drawnRoute ? { route: drawnRoute } : {}),
          pressureRating: props.pressureRating ?? 155, // bar (design pressure)
          ports: pipePorts,  // Pipes are bidirectional - flow determined by physics
          fluid: pipeFluid
        };

        this.plantState.components.set(id, pipe);
        (pipe as any).nqa1 = props.nqa1 ?? false;
        (pipe as any).roughness = props.roughness ?? ROUGHNESS_COMMERCIAL_STEEL; // m
        if (props.pebbleChute === true) pipe.pebbleChute = true;
        if (props.initialNcg) {
          (pipe as any).initialNcg = props.initialNcg;
        }
        break;
      }

      case 'valve': {
        // Create valve-specific fluid state from user properties
        // If matchUpstream is true, use placeholder values - factory will override
        const matchUpstream = props.matchUpstream !== false; // Default true
        const valveFluid: Fluid = {
          temperature: props.initialTemperature !== undefined ? props.initialTemperature + 273.15 : 323.15, // Default 50°C
          pressure: props.initialPressure !== undefined ? props.initialPressure * 1e5 : 1e6, // Default 10 bar
          phase: 'liquid',
          quality: 0,
          flowRate: 0
        };

        if (props.coolant) fillWith(valveFluid, props.coolant);

        // Regular valves (gate, globe, ball, butterfly) are bidirectional
        const valve: ValveComponent = {
          id,
          type: 'valve',
          label: props.name || 'Valve',
          position: { x: worldX, y: worldY },
          rotation: 0,
          diameter: props.diameter,
          ...(props.seatDiameter > 0 ? { seatDiameter: props.seatDiameter } : {}),
          opening: props.initialPosition / 100,
          valveType: props.type || 'gate',
          pressureRating: props.pressureRating,
          ports: bidirectionalPorts,
          fluid: valveFluid
        };
        // Store matchUpstream for factory to use
        (valve as any).matchUpstream = matchUpstream;

        this.plantState.components.set(id, valve);
        (valve as any).nqa1 = props.nqa1 ?? false;
        break;
      }

      case 'check-valve': {
        // Check valves are directional - flow only in forward direction
        const checkValve: ValveComponent = {
          id,
          type: 'valve',
          label: props.name || 'Check Valve',
          position: { x: worldX, y: worldY },
          rotation: 0,
          diameter: props.diameter,
          opening: 0,  // Starts closed, opens based on ΔP
          valveType: 'check',
          pressureRating: props.pressureRating,
          crackingPressure: (props.crackingPressure || 0.1) * 1e5,  // bar to Pa
          ports: directionalPorts,
          fluid: defaultFluid
        };

        this.plantState.components.set(id, checkValve);
        (checkValve as any).nqa1 = props.nqa1 ?? false;
        // valveType stays 'check' (selects behavior + dialog); the
        // swing/lift/tilting-disc flavor is stored separately
        (checkValve as any).checkValveType = props.type || 'swing';
        break;
      }

      case 'relief-valve': {
        // Relief valves are directional - inlet from system, outlet to atmosphere/tank
        const reliefValve: ValveComponent = {
          id,
          type: 'valve',
          label: props.name || 'Relief Valve',
          position: { x: worldX, y: worldY },
          rotation: 0,
          diameter: props.diameter,
          opening: 0,  // Starts closed, opens at setpoint
          valveType: 'relief',
          pressureRating: props.pressureRating,
          setpoint: (props.setpoint || 170) * 1e5,  // bar to Pa
          blowdown: (props.blowdown || 5) / 100,    // % to fraction
          capacity: props.capacity || 100,          // kg/s
          ports: directionalPorts,
          fluid: defaultFluid
        };

        this.plantState.components.set(id, reliefValve);
        (reliefValve as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'porv': {
        // PORVs are directional like relief valves, but can be manually controlled
        const porv: ValveComponent = {
          id,
          type: 'valve',
          label: props.name || 'PORV',
          position: { x: worldX, y: worldY },
          rotation: 0,
          diameter: props.diameter,
          opening: props.initialPosition === 'open' ? 1 : 0,
          valveType: 'porv',
          pressureRating: props.pressureRating,
          setpoint: (props.setpoint || 165) * 1e5,  // bar to Pa
          blowdown: (props.blowdown || 3) / 100,    // % to fraction
          capacity: props.capacity || 50,           // kg/s
          controlMode: props.initialPosition || 'auto',  // 'auto', 'open', 'closed'
          hasBlockValve: props.hasBlockValve !== false,
          ports: directionalPorts,
          fluid: defaultFluid
        };

        this.plantState.components.set(id, porv);
        (porv as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'pump': {
        // Calculate diameter based on flow capacity
        // Small pumps (~100 kg/s): ~0.3m, Large RCPs (~5000 kg/s): ~1.5m
        const flow = props.ratedFlow || 1000;
        const calculatedDiameter = pumpBoreForFlow(flow);

        // Pump orientation is handled in rendering via transforms, not rotation
        // Rotation stays 0 for all pumps
        const pumpRotation = 0;
        const orientation = props.orientation || 'left-right';

        // Port positions for upright RCP-style pump
        // Layout: motor on top, coupling, casing, suction nozzle, inlet pipe at bottom
        // Outlet is on the side (volute discharge)
        // Port IDs must include component ID to be unique across multiple pumps
        const portPositions = this.pumpPortPositions(calculatedDiameter, orientation);
        const pumpPorts: Port[] = [
          { id: `${id}-inlet`, position: portPositions.inlet, direction: 'in' },
          { id: `${id}-outlet`, position: portPositions.outlet, direction: 'out' }
        ];

        // Create pump-specific fluid state from user properties
        // If matchUpstream is true, use placeholder values - factory will override
        const matchUpstream = props.matchUpstream !== false; // Default true
        const pumpFluid: Fluid = {
          temperature: props.initialTemperature !== undefined ? props.initialTemperature + 273.15 : 323.15, // Default 50°C
          pressure: props.initialPressure !== undefined ? props.initialPressure * 1e5 : 1e6, // Default 10 bar
          // A compressor starts full of gas (initialNcg, or its upstream's)
          phase: props.type === 'compressor' ? 'vapor' : 'liquid',
          quality: props.type === 'compressor' ? 1 : 0,
          flowRate: 0
        };

        if (props.coolant) fillWith(pumpFluid, props.coolant);

        const pump: PumpComponent = {
          id,
          type: 'pump',
          label: props.name || 'Pump',
          position: { x: worldX, y: worldY },
          rotation: pumpRotation,
          // Above the local ground, like every other component (this used to
          // be dropped for pumps, so a preset's basement elevation and the
          // dialog's field were both silently ignored)
          elevation: props.elevation ?? 0,
          diameter: calculatedDiameter,
          running: props.initialState === 'on',
          // The setpoint: a new pump runs at its rated speed. The motor's RPM
          // is a separate, informational rating.
          speed: 1.0,
          ratedRpm: props.ratedRpm,
          flywheelInertia: props.flywheelInertia ?? 0,
          ratedFlow: props.ratedFlow,
          ratedHead: props.ratedHead,
          pressureRating: props.pressureRating,
          motorElevation: props.motorElevation ?? DEFAULT_PUMP_MOTOR_ELEVATION,
          initialFill: props.initialFill === 'dry' ? 'dry' : 'primed',
          dischargeCheck: props.dischargeCheck === true,
          ports: pumpPorts,
          fluid: pumpFluid
        };
        // Store orientation and matchUpstream for factory to use
        (pump as any).orientation = orientation;
        (pump as any).matchUpstream = matchUpstream;
        // Dialog-visible ratings not otherwise used by the drawn shape
        pump.pumpType = props.type || 'centrifugal';
        if (pump.pumpType === 'compressor') {
          if (props.shaftTurbineId) pump.shaftTurbineId = props.shaftTurbineId;
          if (props.ratedInletDensity > 0) pump.ratedInletDensity = props.ratedInletDensity;
          if (props.initialNcg) (pump as any).initialNcg = props.initialNcg;
          // No metres of steam at room temperature to begin with: a dry casing
          if (gasFilled(props.initialNcg)) pumpFluid.pressure = MIN_STEAM_PRESSURE_PA;
        }
        (pump as any).efficiency = (pump.pumpType === 'electromagnetic' ? props.emEfficiency ?? 100 * EM_EFFICIENCY : props.efficiency ?? 85) / 100; // % to 0-1
        (pump as any).npshRequired = props.npshRequired ?? 5; // m

        const unfit = cannotHold(pump, props.coolant ?? 'water', this.plantState);
        if (unfit) {
          this.lastRefusal = unfit;
          return null;
        }
        this.plantState.components.set(id, pump);
        (pump as any).nqa1 = props.nqa1 ?? false;
        break;
      }

      case 'heat-exchanger': {
        // Use user-specified dimensions first (needed for port positioning)
        // For vertical: width is diameter, height is length (tubes run vertically)
        // For horizontal: swap width/height so tubes run horizontally
        const isVertical = props.orientation === 'vertical';
        const shellDiam = props.shellDiameter || 2.5;
        const shellLen = props.shellLength || 8;
        // Cap plenum length to shell radius (semi-ellipsoid can't exceed the diameter it matches)
        const maxPlenumLen = shellDiam / 2;
        const plenumLen = Math.min(props.plenumLength || 0.8, maxPlenumLen);

        // Pressure ratings
        const tubePressureRating = props.tubePressure || 150; // bar
        const shellPressureRating = props.shellPressure || 60; // bar

        // Tube wall from the tube-side rating - the same wall the simulation
        // cuts the bore from (wall-sizing.ts)
        const tubeOD_m = (props.tubeOD || 19) / 1000; // mm to m
        const tubeThickness_m = hxTubeWall(
          { tubePressureRating, nqa1: props.nqa1 ?? true, material: props.material, label: props.name }, tubeOD_m);
        const tubeID_m = tubeOD_m - 2 * tubeThickness_m;

        const tubeCount = props.tubeCount || 3000;
        const hxType = props.hxType || 'utube';

        const bundleCount = Math.max(1, Math.round(props.bundleCount || 1));
        const hxPorts = heatExchangerPorts({
          id, isVertical, hxType,
          shellDiameter: shellDiam, shellLength: shellLen,
          plenumLength: plenumLen, bundleCount,
        });

        const hx: HeatExchangerComponent = {
          id,
          type: 'heatExchanger',
          label: props.name || 'Heat Exchanger',
          position: { x: worldX, y: worldY },
          rotation: 0, // No rotation - we swap width/height for orientation
          elevation: props.elevation !== undefined ? props.elevation : 2, // Elevation for shadow rendering
          width: isVertical ? shellDiam : shellLen,
          height: isVertical ? shellLen : shellDiam,
          hxType: hxType,
          // Moving-boundary once-through boiler model (opt-in; see
          // docs/otsg-moving-boundary-design.md)
          ...(props.tubeModel === 'moving-boundary' || props.tubeModel === 'sectioned' ? { tubeModel: props.tubeModel } : {}),
          ...(bundleCount > 1 ? { bundleCount } : {}),
          primaryFluid: {
            ...defaultFluid,
            pressure: tubePressureRating * 100000
          },
          secondaryFluid: {
            temperature: 280 + 273.15,
            pressure: shellPressureRating * 100000,
            phase: 'two-phase',
            quality: 0.5,
            flowRate: 0
          },
          // The real count - the simulation sizes area, volume and flow
          // from it. (It was a visual 5 with the real count kept in
          // realTubeCount, which the simulation never read: a built SG
          // simulated as 5 tubes. The renderer caps what it draws itself.)
          tubeCount,
          ports: hxPorts,
          pressureRating: shellPressureRating,
          plenumLength: plenumLen
        };

        for (const [pick, fluid, side] of [[props.tubeCoolant, hx.primaryFluid!, 'tube'], [props.shellCoolant, hx.secondaryFluid!, 'shell']] as const) {
          if (!pick || pick === 'water') continue;
          const no = cannotHold(hx, pick, this.plantState, side);
          if (no) {
            this.lastRefusal = no;
            return null;
          }
          Object.assign(fluid, { phase: 'liquid', quality: 0, ...startingConditions(pick), coolant: pick });
        }

        // Store pressure ratings for wall thickness calculations
        (hx as any).tubePressureRating = tubePressureRating;
        (hx as any).shellPressureRating = shellPressureRating;
        // Explicit orientation (width/height encode it too, but ambiguously
        // for squat shells - see hxIsVertical)
        (hx as any).orientation = isVertical ? 'vertical' : 'horizontal';

        (hx as any).tubeOD = tubeOD_m;
        setHxGasFill(hx, 'initialNcg', props.initialNcg);
        setHxGasFill(hx, 'shellInitialNcg', props.shellInitialNcg);
        // Refuse a bundle that cannot be built here, at placement, with the
        // same geometry the simulation will use
        if (!(hxShellSideVolume(hx, tubeID_m) > 0)) {
          throw new Error(`[HX] ${tubeCount} tubes of ${props.tubeOD || 19} mm do not fit a ` +
            `${shellDiam} m x ${shellLen} m shell. Fewer or thinner tubes, or a bigger shell.`);
        }

        this.plantState.components.set(id, hx);
        (hx as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'turbine-generator': {
        // Calculate turbine dimensions based on rated power
        // Realistic sizing: a single-casing turbine is ~3m minimum, ~13m for 1000 MW
        const ratedPowerMW = props.ratedPower || 1000;
        const turbineLength = 3 + (ratedPowerMW / 500) * 5;  // 3m base + 5m per 500 MW
        const exhaustDiameter = 1.5 + (ratedPowerMW / 1000) * 2;  // 1.5m base + 2m per GW

        // Calculate rated steam flow from power and efficiency
        const P_in = (props.inletPressure || 60) * 1e5;  // Pa
        const P_out = (props.exhaustPressure || 0.05) * 1e5;  // Pa
        const eta_t = (props.turbineEfficiency || 85) / 100;
        const eta_g = (props.generatorEfficiency || 98) / 100;
        const isGas = props.turbineType === 'gas';
        const ratedSteamFlow = isGas ? props.ratedGasFlow : ratedSteamFlowFor(
          (ratedPowerMW * 1e6) / eta_g, P_in, P_out, eta_t,
          turbineExtractionSlots().map(slot => (props[extractionSlotField(slot)] ?? 0) * 1e5));  // kg/s

        const orientation = props.orientation || 'left-right';

        // Build extraction ports array from config. Any positive pressure is
        // accepted: the staged expansion only credits bleeds strictly inside
        // the machine's live (P_out, P_in) range, so an out-of-range setting
        // is inert rather than invalid, and rejecting it here silently is how
        // extraction settings used to vanish without a trace.
        const extractionPorts: ExtractionPort[] = [];
        for (const slot of turbineExtractionSlots()) {
          const pressure = (props[extractionSlotField(slot)] || 0) * 1e5;  // bar to Pa
          if (pressure > 0) {
            extractionPorts.push({ id: extractionSlotPortId(slot), pressure });
          }
        }

        // Sort extraction ports by pressure descending (highest first, closest to inlet)
        extractionPorts.sort((a, b) => b.pressure - a.pressure);

        // Adjust port positions based on orientation and size
        // Outlet Y offset for exhaust (points slightly downward toward condenser)
        const outletY = exhaustDiameter * 0.5;  // Outlet side is larger
        const turbineGenPorts: Port[] = orientation === 'left-right' ? [
          {
            id: `${id}-inlet`,
            position: { x: -turbineLength / 2, y: 0 },
            direction: 'in'
          },
          {
            id: `${id}-outlet`,
            position: { x: turbineLength / 2, y: outletY * 0.8 },  // Exhaust points down-right
            direction: 'out'
          }
        ] : [
          {
            id: `${id}-inlet`,
            position: { x: turbineLength / 2, y: 0 },
            direction: 'in'
          },
          {
            id: `${id}-outlet`,
            position: { x: -turbineLength / 2, y: outletY * 0.8 },  // Exhaust points down-left
            direction: 'out'
          }
        ];

        // Pressure rating is 1.5x inlet pressure (provides margin for transients)
        const turbinePressureRating = (props.inletPressure || 60) * 1.5;

        // Inlet temperature should be saturation temperature at inlet pressure

        const turbineGen: TurbineGeneratorComponent = {
          id,
          type: 'turbine-generator',
          label: props.name || 'Turbine-Generator',
          position: { x: worldX, y: worldY },
          rotation: 0,
          width: turbineLength,
          height: exhaustDiameter,
          orientation,
          generatorEnd: props.generatorEnd ?? 'exhaust',
          stages: props.stages || 3,
          running: true,
          power: 0,
          ratedPower: ratedPowerMW * 1e6,  // Convert MW to W
          ratedSteamFlow,
          efficiency: eta_t,
          generatorEfficiency: eta_g,
          governorValve: (props.governorValve ?? 100) / 100,  // Convert % to 0-1
          // The design point for the swallowing bound is stamped explicitly
          // at placement, from the dialog's inlet pressure. It used to be
          // frozen by the factory from inletFluid - but inletFluid is the
          // CASING's initial state (resume.ts writes the live node state
          // there), and a machine before steam admission holds condenser-side
          // steam, not throttle steam. Seeding the casing at throttle
          // pressure put tons of live steam in the node (the node's volume
          // is sized to hold the machine's whole steam-path inventory), and
          // t=0 blew it down through the condenser.
          designInletPressure: P_in,
          // Blading. A zero diameter in the dialog means "no declared
          // diameter" - each stage is then sized for its own optimum
          // blade-speed ratio at the next simulation build, which is what a
          // competently designed machine is (see turbine-efficiency.ts).
          ...(props.bladeDiameter > 0 ? { bladeDiameter: props.bladeDiameter } : {}),
          ...(props.bladeRows > 0 ? { bladeRows: Math.round(props.bladeRows) } : {}),
          degreeOfReaction: (props.degreeOfReaction ?? 50) / 100,
          generatorPoles: Number(props.generatorPoles ?? 2),
          inletFluid: {
            temperature: saturationTemperature(P_out),
            pressure: P_out,
            phase: 'vapor',
            quality: 1.0,
            flowRate: 0
          },
          outletFluid: {
            temperature: 40 + 273.15,
            pressure: P_out,
            phase: 'two-phase',
            quality: 0.9,
            flowRate: 0
          },
          ports: turbineGenPorts,
          extractionPorts: extractionPorts.length > 0 ? extractionPorts : undefined
        };
        // Add pressure rating for pipe creation
        (turbineGen as any).pressureRating = turbinePressureRating;
        // Dialog round-trip: the dialog edits turbineEfficiency; 'efficiency'
        // is the simulation-facing alias kept in sync by updateComponent
        (turbineGen as any).turbineEfficiency = eta_t;

        if (isGas) {
          turbineGen.turbineType = 'gas';
          turbineGen.initialNcg = gasFilled(props.initialNcg) ? props.initialNcg : { He: P_out / 1e5 };
          if (props.bypassValveId) turbineGen.bypassValveId = props.bypassValveId;
          for (const f of [turbineGen.inletFluid, turbineGen.outletFluid]) {
            Object.assign(f!, { temperature: 600, pressure: MIN_STEAM_PRESSURE_PA, phase: 'vapor', quality: 1 });
          }
        }

        this.plantState.components.set(id, turbineGen);
        this.syncTurbineExtractionPortObjects(turbineGen);
        (turbineGen as any).nqa1 = props.nqa1 ?? false;

        // Create exhaust pipe (like condensers come with pumps, turbines come with exhaust pipes)
        // This provides a buffer volume for the work extraction process
        const exhaustPipeId = `${id}-exhaust`;
        const exhaustPipeLength = 2 + (ratedPowerMW / 500) * 1;  // 2m base + 1m per 500 MW
        // Duct sized for CAPACITY, not looks: at condenser pressure the steam
        // is so thin that a small duct holds ~20 kg while passing the full
        // steam flow, and its ~25 ms residence time pins the solver's
        // advective (Courant) dt cap at a few ms. Real LP exhaust trunks are
        // enormous for the same physical reason. Target ~0.25 s residence at
        // rated steam flow (~0.05 m^3 per kg/s, measured on the presets).
        const exhaustTargetVolume = 0.05 * ratedSteamFlow;
        const exhaustPipeDiameter = Math.sqrt((4 * exhaustTargetVolume) / (Math.PI * exhaustPipeLength));

        // Position the exhaust pipe below the turbine outlet
        const exhaustPipeX = orientation === 'left-right'
          ? worldX + turbineLength / 2 + exhaustPipeLength / 2 + 0.5
          : worldX - turbineLength / 2 - exhaustPipeLength / 2 - 0.5;
        const exhaustPipeY = worldY + exhaustDiameter * 0.4 + exhaustPipeLength / 2;  // Below and extending down

        const exhaustPipePorts: Port[] = [
          {
            id: `${exhaustPipeId}-top`,
            position: { x: 0, y: -exhaustPipeLength / 2 },  // Top of vertical pipe
            direction: 'both'
          },
          {
            id: `${exhaustPipeId}-bottom`,
            position: { x: 0, y: exhaustPipeLength / 2 },   // Bottom of vertical pipe
            direction: 'both'
          }
        ];

        // Exhaust steam conditions: start with saturated liquid at exhaust pressure.
        // At very low pressures (e.g., 0.05 bar), high-quality steam has extremely low density,
        // causing sanity check failures. Starting with liquid is more realistic for startup
        // conditions anyway - the simulation will evolve to steady-state two-phase conditions.
        const T_sat_exhaust = 273.15 + 33;  // ~33°C saturation temp at low condenser pressures
        // Same rating as the turbine (1.5x inlet): the duct takes the full
        // startup flow spike (~8 bar measured) and a stuck-open governor
        // could expose it to inlet pressure. Without a rating it would get
        // NO burst state (unbreakable), and pipes chained from it would
        // inherit only the condenser's ~2 bar.
        const exhaustWallThickness = designWallThickness({
          pressureBar: turbinePressureRating, diameter: exhaustPipeDiameter,
          measuredOn: 'inner', form: 'welded', nqa1: false, material: props.material, label: 'Exhaust Pipe',
        });
        const exhaustPipe: PipeComponent = {
          id: exhaustPipeId,
          type: 'pipe',
          label: 'Exhaust Pipe',
          position: { x: exhaustPipeX, y: exhaustPipeY },
          rotation: 0,
          diameter: exhaustPipeDiameter,
          thickness: Math.round(exhaustWallThickness * 1000) / 1000,
          // Same steam path as the casing, so the same alloy
          ...(props.material ? { material: props.material } : {}),
          length: exhaustPipeLength,
          pressureRating: turbinePressureRating,
          ports: exhaustPipePorts,
          ...(isGas ? { initialNcg: { ...turbineGen.initialNcg } } : {}),
          fluid: isGas ? { ...turbineGen.outletFluid! } : {
            temperature: T_sat_exhaust,  // Saturation temp at exhaust pressure
            pressure: P_out,             // Exhaust pressure (e.g., 0.05 bar = 5 kPa)
            phase: 'liquid',             // Start with liquid - will flash if needed during simulation
            quality: 0,                  // Saturated liquid
            flowRate: 0
          }
        };

        this.plantState.components.set(exhaustPipeId, exhaustPipe);

        // Automatically connect turbine outlet to exhaust pipe inlet
        this.createConnection(`${id}-outlet`, `${exhaustPipeId}-top`);

        console.log(`[Turbine] Created exhaust pipe: ${exhaustPipeLength.toFixed(1)}m long, ${exhaustPipeDiameter.toFixed(2)}m diameter`);
        break;
      }

      case 'turbine-driven-pump': {
        // Calculate dimensions based on pump flow
        const ratedPumpFlow = props.ratedPumpFlow || 50;  // kg/s
        const assemblyLength = 2 + (ratedPumpFlow / 100) * 1.5;  // 2m base + 1.5m per 100 kg/s
        const diameter = 0.5 + (ratedPumpFlow / 200) * 0.5;  // 0.5m base + 0.5m per 200 kg/s

        const P_in = (props.inletPressure || 60) * 1e5;  // Pa
        const P_out = (props.exhaustPressure || 1) * 1e5;  // Pa
        const eta_t = (props.turbineEfficiency || 70) / 100;
        const eta_p = (props.pumpEfficiency || 75) / 100;

        // Calculate required steam flow from pump power requirements
        const rho = 1000;  // kg/m³
        const g = 9.81;
        const Q = ratedPumpFlow / rho;  // m³/s
        const H = props.ratedHead || 500;
        const shaftPower = rho * g * Q * H / eta_p;

        const ratedSteamFlow = ratedSteamFlowFor(shaftPower, P_in, P_out, eta_t);  // kg/s

        const orientation = props.orientation || 'left-right';

        // Ports: steam inlet, steam exhaust, pump suction, pump discharge
        // Layout: turbine on one end, pump on other
        const tdPumpPorts: Port[] = orientation === 'left-right' ? [
          // Steam side (left)
          { id: `${id}-steam-inlet`, position: { x: -assemblyLength / 2, y: -diameter / 3 }, direction: 'in' },
          { id: `${id}-steam-exhaust`, position: { x: -assemblyLength / 2, y: diameter / 3 }, direction: 'out' },
          // Pump side (right)
          { id: `${id}-pump-suction`, position: { x: assemblyLength / 2, y: diameter / 3 }, direction: 'in' },
          { id: `${id}-pump-discharge`, position: { x: assemblyLength / 2, y: -diameter / 3 }, direction: 'out' }
        ] : [
          // Steam side (right)
          { id: `${id}-steam-inlet`, position: { x: assemblyLength / 2, y: -diameter / 3 }, direction: 'in' },
          { id: `${id}-steam-exhaust`, position: { x: assemblyLength / 2, y: diameter / 3 }, direction: 'out' },
          // Pump side (left)
          { id: `${id}-pump-suction`, position: { x: -assemblyLength / 2, y: diameter / 3 }, direction: 'in' },
          { id: `${id}-pump-discharge`, position: { x: -assemblyLength / 2, y: -diameter / 3 }, direction: 'out' }
        ];

        const tdPump: TurbineDrivenPumpComponent = {
          id,
          type: 'turbine-driven-pump',
          label: props.name || 'TD Pump',
          position: { x: worldX, y: worldY },
          rotation: 0,
          width: assemblyLength,
          height: diameter,
          orientation,
          stages: props.stages || 1,
          running: true,
          pressureRating: props.pressureRating,
          // Turbine properties
          ratedSteamFlow,
          designInletPressure: P_in,
          turbineEfficiency: eta_t,
          governorValve: (props.governorValve ?? 100) / 100,
          inletFluid: {
            temperature: 280 + 273.15,
            pressure: P_in,
            phase: 'vapor',
            quality: 1.0,
            flowRate: 0
          },
          outletFluid: {
            temperature: 100 + 273.15,
            pressure: P_out,
            phase: 'two-phase',
            quality: 0.9,
            flowRate: 0
          },
          // Pump properties
          pumpFlow: 0,
          ratedPumpFlow,
          ratedHead: props.ratedHead || 500,
          pumpEfficiency: eta_p,
          ports: tdPumpPorts
        };

        this.plantState.components.set(id, tdPump);
        (tdPump as any).nqa1 = props.nqa1 ?? true;

        // Create exhaust pipe for steam exhaust (similar to main turbine)
        // TD pump exhaust is lower pressure/flow than main turbine
        const tdExhaustPipeId = `${id}-exhaust`;
        const tdExhaustPipeLength = 1.5;  // Smaller than main turbine
        const tdExhaustPipeDiameter = 0.3 + (ratedSteamFlow / 50) * 0.2;  // 0.3m base + 0.2m per 50 kg/s

        // Position the exhaust pipe below the steam exhaust port
        const tdExhaustPipeX = orientation === 'left-right'
          ? worldX - assemblyLength / 2 - tdExhaustPipeLength / 2 - 0.3
          : worldX + assemblyLength / 2 + tdExhaustPipeLength / 2 + 0.3;
        const tdExhaustPipeY = worldY + diameter / 3 + tdExhaustPipeLength / 2;

        const tdExhaustPipePorts: Port[] = [
          {
            id: `${tdExhaustPipeId}-top`,
            position: { x: 0, y: -tdExhaustPipeLength / 2 },
            direction: 'both'
          },
          {
            id: `${tdExhaustPipeId}-bottom`,
            position: { x: 0, y: tdExhaustPipeLength / 2 },
            direction: 'both'
          }
        ];

        const tdExhaustPipe: PipeComponent = {
          id: tdExhaustPipeId,
          type: 'pipe',
          label: 'TD Pump Exhaust',
          position: { x: tdExhaustPipeX, y: tdExhaustPipeY },
          rotation: 0,
          diameter: tdExhaustPipeDiameter,
          thickness: 0.008,  // 8mm wall thickness
          length: tdExhaustPipeLength,
          ports: tdExhaustPipePorts,
          fluid: {
            temperature: 100 + 273.15,  // ~100°C exhaust steam
            pressure: P_out,
            phase: 'two-phase',
            quality: 0.9,
            flowRate: 0
          }
        };

        this.plantState.components.set(tdExhaustPipeId, tdExhaustPipe);

        // Automatically connect TD pump steam exhaust to exhaust pipe
        this.createConnection(`${id}-steam-exhaust`, `${tdExhaustPipeId}-top`);

        console.log(`[TD Pump] Created exhaust pipe: ${tdExhaustPipeLength.toFixed(1)}m long, ${tdExhaustPipeDiameter.toFixed(2)}m diameter`);
        break;
      }

      case 'condenser': {
        // Calculate dimensions from volume and height
        const condenserVolume = props.volume || 100;  // m³
        const condenserHeight = props.height || 3;    // m
        // Assuming square footprint: V = W * W * H
        const condenserWidth = Math.sqrt(condenserVolume / condenserHeight);

        // Condenser ports: steam inlet at top, condensate outlet at bottom
        // This ensures proper phase separation - steam enters high, liquid drains low
        const condenserPorts: Port[] = [
          {
            id: `${id}-inlet`,
            // Top of condenser (negative y = up in screen coords, but we use y position to indicate vertical)
            position: { x: -condenserWidth / 2, y: -condenserHeight / 2 + 0.3 },
            direction: 'in'  // Steam inlet
          },
          {
            id: `${id}-outlet`,
            // Bottom of condenser - hotwell drain
            position: { x: condenserWidth / 2, y: condenserHeight / 2 - 0.3 },
            direction: 'out'  // Condensate outlet
          }
        ];

        const condenser: CondenserComponent = {
          id,
          type: 'condenser',
          label: props.name || 'Condenser',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,  // Default to ground level
          width: condenserWidth,
          height: condenserHeight,
          pressureRating: props.pressureRating ?? 1.1,  // bar (stored in bar for consistency with other components)
          heatRejection: 0,
          coolingWaterTemp: props.coolingWaterTemp + 273.15,
          coolingWaterFlow: props.coolingWaterFlow || 50000,  // kg/s
          coolingCapacity: (props.coolingCapacity || 2000) * 1e6,  // MW to W
          operatingPressure: props.operatingPressure * 1e5,  // bar to Pa
          tubeCount: 10000,  // Default tube count
          ports: condenserPorts,  // Condensers are bidirectional - steam in, condensate out determined by physics
          ...(props.coolsGas ? {
            coolsGas: true, gasOutletTemperature: (props.gasOutletTemperature ?? 30) + 273.15, fillLevel: 0,
          } : {}),
          fluid: props.coolsGas ? {
            temperature: (props.gasOutletTemperature ?? 30) + 273.15,
            pressure: MIN_STEAM_PRESSURE_PA, phase: 'vapor', quality: 1, flowRate: 0,
          } : {
            temperature: props.coolingWaterTemp + 273.15 + 10,
            pressure: props.operatingPressure * 100000,
            phase: 'two-phase',
            quality: 0,
            flowRate: 0
          }
        };

        this.plantState.components.set(id, condenser);
        (condenser as any).nqa1 = props.nqa1 ?? false;
        const withPump = !!props.includesPump && !props.coolsGas;   // no condensate to pump
        (condenser as any).includesPump = withPump;
        if (props.initialNcg) {
          (condenser as any).initialNcg = props.initialNcg;
        }

        // If includesPump, also create a condensate pump
        if (withPump) {
          const pumpId = this.generateComponentId('pump');
          // It has to lift out what the condenser makes: the steam its duty
          // condenses at the operating pressure, with the usual tenth over
          const shellPressure = props.operatingPressure * 1e5;
          const ratedFlow = Math.ceil(1.1 * (props.coolingCapacity || 2000) * 1e6 /
            (saturatedVaporEnthalpy(shellPressure) - saturatedLiquidEnthalpy(shellPressure)));
          const pumpDiameter = pumpBoreForFlow(ratedFlow);
          const at = this.pumpPortPositions(pumpDiameter, 'left-right');
          const pumpPorts: Port[] = [
            { id: `${pumpId}-inlet`, position: at.inlet, direction: 'in' },
            { id: `${pumpId}-outlet`, position: at.outlet, direction: 'out' }
          ];
          const condensatePump: PumpComponent = {
            id: pumpId,
            type: 'pump',
            label: 'Condensate Pump',
            position: { x: worldX + condenserWidth / 2 + 0.5 + pumpDiameter, y: worldY + condenserHeight / 2 + 0.5 },
            rotation: 0,
            elevation: props.elevation ?? 0,  // Same elevation as condenser
            diameter: pumpDiameter,
            running: true,
            speed: 1.0,
            ratedFlow,
            ratedHead: 200,
            // Condensate service: near-vacuum suction + 200 m shutoff head, ~25 bar class
            pressureRating: 25,
            ports: pumpPorts,
            fluid: {
              temperature: props.coolingWaterTemp + 273.15 + 10,
              pressure: props.operatingPressure * 100000,
              phase: 'liquid',
              quality: 0,
              flowRate: 0
            }
          };
          this.plantState.components.set(pumpId, condensatePump);

          // Automatically connect condenser outlet (bottom) to pump inlet
          this.createConnection(`${id}-outlet`, `${pumpId}-inlet`);
        }
        break;
      }

      case 'generator': {
        // Generators are mechanical components connected to turbines
        // Using tank type for simplicity (will be rendered differently)
        const generator: TankComponent = {
          id,
          type: 'tank',
          label: props.name || 'Generator',
          position: { x: worldX, y: worldY },
          rotation: 0,
          width: 1.2,
          height: 1,
          wallThickness: 0.1,
          fillLevel: 0,  // Generators don't have fluid
          ports: [
            {
              id: `${id}-shaft`,
              position: { x: -0.6, y: 0 },  // Mechanical shaft connection
              direction: 'in'
            }
          ],
          fluid: {
            temperature: 50 + 273.15,  // Ambient temp
            pressure: 101325,  // Atmospheric
            phase: 'vapor',
            quality: 1,
            flowRate: 0
          }
        };

        this.plantState.components.set(id, generator);
        (generator as any).nqa1 = props.nqa1 ?? false;
        break;
      }

      case 'core': {
        // Create a standalone core component (rendered as fuel assemblies)
        // Using vessel type but with special properties
        const coreHeight = props.height || 3.66;  // Default to typical PWR active height
        if ((props.axialNodes ?? 1) * (props.radialRings ?? 1) > 1) {
          this.lastRefusal = CUT_NEEDS_BARREL;
          return null;
        }
        const coreDiameter = props.diameter || 3.37;  // Default to typical PWR core diameter

        // Calculate actual fuel rod count from diameter and pitch (for simulation)
        // Using square lattice approximation: rods = (π/4) * (D/pitch)² * packing_efficiency
        let actualFuelRodCount = 50000; // Default
        if (props.rodPitch) {
          const pitch_m = (props.rodPitch || 12.6) / 1000;  // mm to m
          const coreArea = Math.PI * Math.pow(coreDiameter / 2, 2);  // m²
          const pitchArea = pitch_m * pitch_m;  // m² per rod
          actualFuelRodCount = Math.floor(coreArea / pitchArea * 0.9);  // 90% packing efficiency
        }
        // Visual count for rendering (8 rods looks good, like demo plant)
        const visualFuelRodCount = 8;

        // Core has 2 connection points: inlet at bottom-center, outlet at top-center
        // This represents the core barrel - flow enters from bottom, exits from top
        const corePorts: Port[] = [
          {
            id: `${id}-inlet`,
            position: { x: 0, y: coreHeight / 2 },   // Bottom center
            direction: 'in'
          },
          {
            id: `${id}-outlet`,
            position: { x: 0, y: -coreHeight / 2 },  // Top center
            direction: 'out'
          }
        ];

        const core: VesselComponent = {
          id,
          type: 'vessel',
          label: props.name || 'Reactor Core',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,  // Match container elevation in isometric mode
          innerDiameter: coreDiameter,
          wallThickness: 0,  // No vessel wall for bare core
          height: coreHeight,
          hasDome: false,  // No dome for bare core
          hasBottom: false,  // No bottom for bare core
          fuelRodCount: visualFuelRodCount,  // Visual count for rendering
          actualFuelRodCount: actualFuelRodCount,  // Real count for simulation
          fuelTemperature: 600 + 273.15,  // Initial fuel temp
          controlRodCount: props.controlRodBanks || 4,  // Number of control rod banks
          // 0 = fully inserted, 1 = fully withdrawn - the same convention as
          // the simulation and renderer (this used to be stored inverted).
          // With startCritical the factory overrides it with the solved
          // critical position at simulation build.
          controlRodPosition: (props.initialRodPosition ?? 50) / 100,
          ports: corePorts,
          fluid: {
            temperature: 320 + 273.15,  // Typical core outlet temp
            pressure: 15500000,  // 155 bar typical PWR pressure
            phase: 'liquid',
            quality: 0,
            flowRate: 0
          }
        };

        // Store additional properties for reference
        (core as any).rodDiameter = props.rodDiameter || 9.5;  // mm
        (core as any).rodPitch = props.rodPitch || 12.6;  // mm
        (core as any).cladThickness = props.cladThickness ?? 0.6;  // mm
        // Microns; 0 = closed, the end-of-life state accident analysis uses
        (core as any).pelletCladGap = props.pelletCladGap ?? 0;
        (core as any).coreBaffle = props.coreBaffle !== false;
        Object.assign(core, rodMaterials(props));
        (core as any).thermalPower = (props.thermalPower || 3000) * 1e6;  // Convert MW to W
        // Fuel design - drives lattice-derived reactivity coefficients
        Object.assign(core, fuelFromDialog(props));
        // Burnable poison: absent = auto-sized by the factory
        (core as any).autoPoison = props.autoPoison !== false;
        if (props.autoPoison === false && props.burnablePoisonPcm !== undefined) {
          (core as any).burnablePoisonPcm = props.burnablePoisonPcm;
        }
        // Installed startup neutron source (n/s) - what a shut-down core
        // multiplies; see operators/neutronics.ts
        (core as any).startupSourceNps = props.startupSourceNps ?? 1e9;
        // Rods placed at the critical position (rho = 0) by the factory
        (core as any).startCritical = props.startCritical !== false;
        if (props.fuelForm === 'pebbles') {
          (core as any).fuelForm = 'pebbles';
          (core as any).pebbleDiameter = props.pebbleDiameter ?? 60;  // mm
          (core as any).pebbleCount = props.pebbleCount ?? 400000;
          (core as any).heavyMetalPerPebble = props.heavyMetalPerPebble ?? 7;  // g
          (core as any).trisoDefectFraction = props.trisoDefectFraction ?? DEFAULT_TRISO_DEFECT_FRACTION;
          (core as any).kernelMaterial = props.kernelMaterial ?? DEFAULT_TRISO_KERNEL;
          (core as any).reflectorThickness = props.reflectorThickness ?? 0.8;  // m
        }

        this.plantState.components.set(id, core);
        (core as any).nqa1 = props.nqa1 ?? true;
        break;
      }

      case 'reactor-vessel': {
        // Reactor vessel with core barrel - creates two concentric hydraulic regions
        // NOTE: vesselHeight is INNER height (total internal cavity height)
        // This ensures volumes don't depend on wall thickness
        const innerHeight = props.height ?? 12;
        const vesselDiameter = props.innerDiameter ?? 4.4;
        const pressureRating = props.pressureRating ?? 175;
        const barrelDiameter = props.barrelDiameter ?? 3.4;
        const barrelThickness = props.barrelThickness ?? 0.05;
        const barrelBottomGap = props.barrelBottomGap ?? 1.0;
        const barrelTopGap = props.barrelTopGap ?? 0;  // Default: barrel extends to top
        const vesselElevation = props.elevation ?? 0;

        // Wall from the design pressure by the code the NQA-1 box names
        // (Section III for a nuclear vessel) - wall-sizing.ts
        const vesselR = vesselDiameter / 2;
        const wallThickness = designWallThickness({
          pressureBar: pressureRating, diameter: vesselDiameter, measuredOn: 'inner',
          form: 'welded', nqa1: props.nqa1 ?? true, material: props.material,
          label: props.name || 'Reactor Vessel',
        });

        // Calculate barrel geometry accounting for dome curvature
        // The dome is hemispherical with inner radius = vesselR.
        // At the barrel's outer radius, the dome surface is at:
        // z = R - sqrt(R² - r²) from the tangent point with the cylinder
        // This is the "dome intrusion" - how far the dome curves into the cylindrical region
        // Note: barrelDiameter is the CENTER-LINE diameter (to middle of barrel wall)
        const shape = { height: innerHeight, innerDiameter: vesselDiameter, barrelDiameter, barrelThickness, barrelBottomGap, barrelTopGap };
        // Measured from inner geometry (no wall thickness dependence), the gaps
        // from the inner dome surface at the barrel's outer radius
        const { bottom: barrelBottomElev, height: barrelHeight } = reactorBarrelExtent({ ...shape, wallThickness: 0 });
        const { core: coreVolume, outside: downcomerVolume, barrelInnerRadius: barrelInnerR } =
          reactorVolumes(shape, barrelHeight);

        // Use initial level from config (default 100%)
        const initialFillLevel = (props.initialLevel !== undefined ? props.initialLevel : 100) / 100;
        console.log(`[Construction] Reactor vessel initial level: ${props.initialLevel}% -> fillLevel=${initialFillLevel}`);

        // Create the core barrel ID
        const coreBarrelId = `${id}-core`;

        // Vessel ports for external piping (to the downcomer region)
        const vesselPorts: Port[] = [
          { id: `${id}-inlet-left`, position: { x: -vesselR, y: -innerHeight / 4 }, direction: 'both' },
          { id: `${id}-outlet-right`, position: { x: vesselR, y: -innerHeight / 4 }, direction: 'both' }
        ];

        // Create the main reactor vessel component - this IS the downcomer hydraulic region
        const reactorVessel: ReactorVesselComponent = {
          id,
          type: 'reactorVessel',
          label: props.name || 'Reactor Vessel',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: vesselElevation,
          innerDiameter: vesselDiameter,
          wallThickness: wallThickness,
          height: innerHeight, // Inner height (volumes don't depend on wall thickness)
          pressureRating: pressureRating,
          barrelDiameter: barrelDiameter,
          barrelThickness: barrelThickness,
          barrelBottomGap: barrelBottomGap,
          barrelTopGap: barrelTopGap,
          coreBarrelId: coreBarrelId,
          ports: vesselPorts, // Vessel now has ports for downcomer connections
          fluid: defaultFluid // Vessel fluid IS the downcomer fluid
        };
        (reactorVessel as any).volume = downcomerVolume;
        (reactorVessel as any).fillLevel = initialFillLevel;

        this.plantState.components.set(id, reactorVessel);
        (reactorVessel as any).nqa1 = props.nqa1 ?? true;
        if (props.bottomPenetrations !== undefined) reactorVessel.bottomPenetrations = Math.round(props.bottomPenetrations);
        if (props.bottomPenetrationDiameter !== undefined) reactorVessel.bottomPenetrationDiameter = props.bottomPenetrationDiameter / 1000; // mm to m
        if (props.initialNcg) {
          (reactorVessel as any).initialNcg = props.initialNcg;
        }

        // Create core barrel component inside the vessel (the core region).
        // Ports are on the vessel axis (x=0) but separated vertically so their
        // indicator dots don't stack (bottom = +height/2 lower, top = -height/2
        // upper, matching the vertical-vessel convention in the presets). If
        // both sat at y=0 the outlet dot hid behind the inlet and was
        // unclickable. Actual flow elevation still comes from the connection.
        const coreBarrelPorts: Port[] = [
          { id: `${coreBarrelId}-bottom`, position: { x: 0, y: barrelHeight / 2 }, direction: 'both' },
          { id: `${coreBarrelId}-top`, position: { x: 0, y: -barrelHeight / 2 }, direction: 'both' }
        ];

        const coreBarrel: CoreBarrelComponent = {
          id: coreBarrelId,
          type: 'coreBarrel',
          label: `${props.name || 'RV'} Core Barrel`,
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: vesselElevation + barrelBottomElev,
          innerDiameter: barrelInnerR * 2,
          thickness: barrelThickness,
          height: barrelHeight,
          bottomGap: barrelBottomGap,
          topGap: barrelTopGap,
          ports: coreBarrelPorts,
          // Two-phase: filled to the level below at build, like the vessel
          fluid: { ...defaultFluid, quality: isTwoPhase ? 0 : defaultQuality },
          containedBy: id // Core barrel is inside the vessel
        };
        (coreBarrel as any).volume = coreVolume;
        (coreBarrel as any).fillLevel = initialFillLevel;
        (coreBarrel as any).isHydraulicOnly = true; // Don't render separately (vessel renders both)
        if (props.initialNcg) {
          // NCG partial pressures are intensive - same fill gas in the core
          // region as the downcomer (a helium RV needs helium in the core)
          (coreBarrel as any).initialNcg = props.initialNcg;
        }

        this.plantState.components.set(coreBarrelId, coreBarrel);

        // Create containment connections between vessel (downcomer) and core barrel
        // Flow area at barrel openings is the barrel inner cross-section
        const barrelOpeningArea = Math.PI * barrelInnerR * barrelInnerR;

        // Bottom connection: downcomer -> core barrel bottom (if barrel doesn't touch vessel bottom)
        if (barrelBottomGap > 0.1) {
          this.plantState.connections.push({
            fromComponentId: id,  // Vessel (downcomer)
            fromPortId: `${id}-inlet-left`,
            toComponentId: coreBarrelId,
            toPortId: `${coreBarrelId}-bottom`,
            fromElevation: barrelBottomGap / 2,
            toElevation: 0,
            flowArea: barrelOpeningArea,
            length: barrelBottomGap
          });
          console.log(`[Construction] Bottom gap connection (flow area: ${barrelOpeningArea.toFixed(2)} m²)`);
        }

        // Top connection: core barrel top -> downcomer (if barrel doesn't touch vessel top)
        if (barrelTopGap > 0.1) {
          this.plantState.connections.push({
            fromComponentId: coreBarrelId,
            fromPortId: `${coreBarrelId}-top`,
            toComponentId: id,  // Vessel (downcomer)
            toPortId: `${id}-outlet-right`,
            fromElevation: barrelHeight,
            toElevation: innerHeight - barrelTopGap / 2,
            flowArea: barrelOpeningArea,
            length: barrelTopGap
          });
          console.log(`[Construction] Top gap connection (flow area: ${barrelOpeningArea.toFixed(2)} m²)`);
        }

        console.log(`[Construction] Created reactor vessel: wall ${(wallThickness * 1000).toFixed(0)}mm, core ${coreVolume.toFixed(1)} m³, downcomer ${downcomerVolume.toFixed(1)} m³`);
        break;
      }

      case 'scram-controller': {
        // Scram controller - electrical cabinet that monitors reactor and triggers scram
        // Size: typical industrial cabinet dimensions
        const controllerWidth = 1.2;  // 1.2m wide (wider to fit text)
        const controllerHeight = 2.0; // 2m tall

        const controller: ControllerComponent = {
          id,
          type: 'controller',
          controllerType: 'scram',
          label: props.name || 'Scram Controller',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          width: controllerWidth,
          height: controllerHeight,
          connectedCoreId: props.connectedCore || undefined,
          setpoints: {
            highPower: props.highPower ?? 125,         // % of nominal
            lowPower: props.lowPower ?? 12,            // % of nominal
            highFuelTemp: (props.highFuelTemp ?? 95) / 100,  // Convert % to fraction
            lowCoolantFlow: props.lowCoolantFlow ?? 10 // kg/s
          },
          ports: [] // Controllers have no hydraulic ports
        };

        this.plantState.components.set(id, controller);
        (controller as any).nqa1 = props.nqa1 ?? true;
        console.log(`[Construction] Created scram controller connected to ${props.connectedCore || 'no core'}`);
        break;
      }

      case 'pid-controller': {
        // Auto-tuned process controller cabinet (same footprint as scram cabinet)
        const controller: ControllerComponent = {
          id,
          type: 'controller',
          controllerType: 'pid',
          label: props.name || 'PID Controller',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          width: 1.2,
          height: 2.0,
          pid: buildPidConfigFromProps(props),
          ports: [] // Controllers have no hydraulic ports
        };

        this.plantState.components.set(id, controller);
        (controller as any).nqa1 = props.nqa1 ?? false;
        console.log(`[Construction] Created PID controller: ${controller.pid!.sensor.kind}(${controller.pid!.sensor.targetId}) -> ${controller.pid!.actuator.kind}(${controller.pid!.actuator.targetId})`);
        break;
      }

      case 'trip-logic': {
        const cabinet: ControllerComponent = {
          id, type: 'controller', controllerType: 'trip', label: props.name || 'Trip Logic',
          position: { x: worldX, y: worldY }, rotation: 0, elevation: props.elevation ?? 0, width: 1.2, height: 2.0,
          trip: { conditions: props.conditions, actions: props.actions, delay: props.delay ?? 0 }, ports: [],
        };
        (cabinet as any).nqa1 = props.nqa1 ?? true;
        this.plantState.components.set(id, cabinet);
        break;
      }

      case 'switchyard': {
        // Switchyard - electrical interconnection to the grid
        // Visual representation: transformer, bus bars, transmission lines
        const switchyardWidth = 15;   // 15m wide (large outdoor facility)
        const switchyardHeight = 12;  // 12m tall (transformer + structures)

        const switchyard: SwitchyardComponent = {
          id,
          type: 'switchyard',
          label: props.name || 'Switchyard',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          width: switchyardWidth,
          height: switchyardHeight,
          transmissionVoltage: 345,  // Fixed at 345 kV
          offsiteLines: props.offsiteLines ?? 2,
          transformerRating: props.transformerRating ?? 1200,
          reliabilityClass: props.reliabilityClass ?? 'standard',
          connectedGeneratorId: props.connectedGenerator || undefined,
          ports: [] // Switchyards connect electrically, not hydraulically
        };

        this.plantState.components.set(id, switchyard);
        (switchyard as any).nqa1 = props.nqa1 ?? false;
        console.log(`[Construction] Created switchyard: ${props.offsiteLines ?? 2} lines, ${props.transformerRating ?? 1200} MW, connected to ${props.connectedGenerator || 'no generator'}`);
        break;
      }

      case 'bus':
      case 'transformer':
      case 'breaker':
      case 'diesel-generator':
      case 'battery': {
        // Electrical distribution: no ports, no flow node. Wired by
        // powerSupplyId (set below from the dialog); see simulation/electrical.ts.
        const size = getDefaultComponentSize(config.type);
        const base: Record<string, any> = {
          id,
          type: config.type,
          label: props.name || config.name || config.type,
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          width: size.width,
          height: size.height,
          ports: [],
        };
        switch (config.type) {
          case 'bus':
            Object.assign(base, { voltage: props.voltage ?? 4160, dc: !!props.dc });
            break;
          case 'transformer':
            Object.assign(base, {
              ratingMVA: props.ratingMVA ?? 10,
              primaryVoltage: props.primaryVoltage ?? 345000,
              secondaryVoltage: props.secondaryVoltage ?? 4160,
            });
            break;
          case 'breaker':
            Object.assign(base, { ratingKW: props.ratingKW ?? 2000, closed: props.closed ?? true });
            break;
          case 'diesel-generator':
            Object.assign(base, {
              ratingKW: props.ratingKW ?? 4000,
              voltage: props.voltage ?? 4160,
              startTime: props.startTime ?? 10,
              fuelHours: props.fuelHours ?? 168,
              fuelFraction: (props.fuelLevel ?? 100) / 100,
              autoStart: props.autoStart ?? true,
              running: props.running ?? false,
            });
            break;
          case 'battery':
            Object.assign(base, {
              voltage: props.voltage ?? 125,
              capacityKWh: props.capacityKWh ?? 250,
              dischargeKW: props.dischargeKW ?? 100,
              chargerKW: props.chargerKW ?? 50,
              chargeFraction: (props.initialCharge ?? 100) / 100,
            });
            break;
        }
        this.plantState.components.set(id, base as unknown as PlantComponent);
        console.log(`[Construction] Created ${config.type} '${id}'`);
        break;
      }

      case 'warehouse': {
        // A supply yard: no ports, no flow node, no thermal node. It exists
        // to HOLD the level's parts list and to show it on the map.
        const warehouse: WarehouseComponent = {
          id,
          type: 'warehouse',
          label: props.name || 'Warehouse',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          width: props.width ?? 6,
          depth: props.depth ?? 4,
          stock: {
            pipeMeters: props.stockPipeMeters ?? 0,
            pipeSpec: props.stockPipeSpec || undefined,
            components: parseStockLines(props.stockLines),
          },
          ports: []   // Parts are carried out by hand, not piped
        };
        this.plantState.components.set(id, warehouse);
        console.log(`[Construction] Created warehouse '${id}': ${describeStock(warehouse.stock)}`);
        break;
      }

      case 'pool': {
        // Spent-fuel pool: a square, open, sunken basin with racks of spent
        // fuel standing in it. Sunken is not a special case - `elevation` is
        // always measured from the local ground, so a pool at grade sits at
        // minus its own depth and its rim lands at 0.
        const side = props.side ?? 12;
        const depth = props.depth ?? 12;
        const half = side / 2;
        const poolPorts: Port[] = [
          { id: `${id}-vent`, position: { x: 0, y: -half }, direction: 'both' },
          { id: `${id}-drain`, position: { x: 0, y: half }, direction: 'both' },
          { id: `${id}-makeup-w`, position: { x: -half, y: 0 }, direction: 'both' },
          { id: `${id}-makeup-e`, position: { x: half, y: 0 }, direction: 'both' },
          // North and south make-up nozzles at the same depth as east/west.
          // They face the viewer, so they name their plan side rather than
          // trying to say it with a front-view x (see Port.planSide).
          { id: `${id}-makeup-n`, position: { x: 0, y: 0 }, direction: 'both', planSide: 'N' as const },
          { id: `${id}-makeup-s`, position: { x: 0, y: 0 }, direction: 'both', planSide: 'S' as const },
        ];
        // Open to the air, so the steam pressure is simply what water at the
        // pool's temperature exerts - the dialog has no pressure to set.
        const poolT = props.initialTemperature !== undefined ? props.initialTemperature + 273.15 : 303.15;
        const poolFill = props.initialLevel !== undefined ? props.initialLevel / 100 : 0.6;
        const poolFluid: Fluid = {
          ...defaultFluid,
          temperature: poolT,
          pressure: Math.max(saturationPressure(poolT), MIN_STEAM_PRESSURE_PA),
          phase: poolFill <= 0 ? 'vapor' : poolFill >= 1 ? 'liquid' : 'two-phase',
        };
        const pool = {
          id,
          type: 'pool' as const,
          label: props.name || 'Spent Fuel Pool',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? -depth,
          side,
          depth,
          wallThickness: props.wallThickness ?? 1.5,
          coverThickness: props.coverThickness ?? 0,
          fillLevel: poolFill,
          fuelPower: (props.fuelPower ?? 5) * 1e6,   // MW -> W
          assemblyCount: props.assemblyCount ?? 800,
          rodsPerAssembly: props.rodsPerAssembly ?? 264,
          rodDiameter: props.rodDiameter ?? 9.5,
          cladThickness: props.cladThickness ?? 0.6,
          rackHeight: props.rackHeight ?? 3.66,
          rackBottomElevation: props.rackBottomElevation ?? 0.5,
          fuelAgeDays: props.fuelAgeDays ?? 30,
          pressureRating: props.pressureRating ?? 2,
          ports: poolPorts,
          fluid: poolFluid,
          initialNcg: props.initialNcg ?? { N2: 0.78, O2: 0.21 },
        };
        (pool as any).nqa1 = props.nqa1 ?? true;
        this.plantState.components.set(id, pool as any);
        console.log(`[Construction] Created spent fuel pool: ${side}x${side}x${depth} m, ` +
          `${props.assemblyCount ?? 800} assemblies at ${props.fuelPower ?? 5} MW`);
        break;
      }

      case 'building': {
        // Building/Containment - large structure that can contain other components
        // Defaults to air at atmospheric pressure, 0% fill level
        const shape = props.buildingShape || 'cylinder';
        const buildingHeight = props.height || 25;

        // Calculate volume and dimensions based on shape
        let volume: number;
        const diameter = props.diameter || 40;
        const buildingWidth = props.width || 40;
        const buildingLength = props.length || 40;

        if (shape === 'cylinder') {
          volume = Math.PI * Math.pow(diameter / 2, 2) * buildingHeight;
        } else {
          volume = buildingWidth * buildingLength * buildingHeight;
        }

        // Default NCG is atmospheric air if not specified
        const defaultNcg = props.initialNcg || {
          N2: 0.78,   // bar - nitrogen
          O2: 0.21,   // bar - oxygen
          Ar: 0.009,  // bar - argon
        };

        // Default fluid is air at atmospheric pressure
        const buildingFluid: Fluid = {
          temperature: props.initialTemperature ? props.initialTemperature + 273.15 : 293, // ~20°C default
          pressure: (props.initialPressure ?? 1.01325) * 1e5, // Default to 1 atm
          phase: props.initialLevel && props.initialLevel > 0 ? 'two-phase' : 'vapor',
          quality: props.initialLevel && props.initialLevel > 0 ? (1 - props.initialLevel / 100) : 1,
          flowRate: 0,
          volume: volume
        };

        // Add NCG to fluid
        const buildingNcg = emptyGasComposition();
        const R = 8.314;
        const T_building = buildingFluid.temperature;
        let buildingNcgPa = 0;
        for (const species of ALL_GAS_SPECIES) {
          const P_bar = (defaultNcg as Record<string, number>)[species];
          if (P_bar && P_bar > 0) {
            const P_Pa = P_bar * 1e5;
            buildingNcg[species as GasSpecies] = (P_Pa * volume) / (R * T_building);
            buildingNcgPa += P_Pa;
          }
        }
        buildingFluid.ncg = buildingNcg;
        // A building is the one component whose fluid.pressure IS the total,
        // so the steam the renderer draws is what is left after the air - the
        // same subtraction (and the same floor) the factory makes.
        buildingFluid.steamPressure = Math.max(
          buildingFluid.pressure - buildingNcgPa, MIN_STEAM_PRESSURE_PA);

        // Ports at the four cardinal points of the wall, at ground level
        const buildingPorts: Port[] = Object.entries(
          buildingWallPortPositions(id, { shape, diameter, width: buildingWidth, length: buildingLength })
        ).map(([portId, position]) => ({ id: portId, position, direction: 'both' as const }));

        const building = {
          id,
          type: 'building' as const,
          label: props.name || 'Building',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          shape: shape as 'cylinder' | 'rectangle',
          height: buildingHeight,
          diameter: shape === 'cylinder' ? diameter : undefined,
          width: shape === 'rectangle' ? buildingWidth : undefined,
          length: shape === 'rectangle' ? buildingLength : undefined,
          // Thickness is the input; the rating is derived from it below, once
          // steelFraction and steelForm are on the component to derive with
          wallThickness: props.wallThickness ?? 1.0,
          steelFraction: props.steelFraction ?? 0.04,
          steelForm: (props.steelForm ?? 'rebar') as 'plate' | 'rebar',
          ringSpacing: props.ringSpacing ?? 0,
          pressureRating: 0,
          sealing: sealingOf(props),
          ventArea: props.ventArea ?? 0,
          ventPressure: props.ventPressure ?? 0.1,
          fanFlow: props.fanFlow ?? 0,
          fanFiltered: props.fanFiltered ?? true,
          stackHeight: props.stackHeight ?? DEFAULT_STACK_HEIGHT,
          basematThickness: props.basematThickness ?? DEFAULT_BASEMAT_THICKNESS,
          fillLevel: (props.initialLevel ?? 0) / 100,
          ports: buildingPorts,
          fluid: buildingFluid,
          initialNcg: defaultNcg
        };

        // Compartments, if the dialog was given any. Parsed through the same
        // helpers the dialog previewed them with, and NOT silently dropped on
        // a bad list: a building whose floors failed to parse would come out
        // as one open volume, which is a different plant from the one asked
        // for and would be found out only in an accident.
        const buildingFloors = parseElevationList(props.floors as string);
        if (buildingFloors.length > 0) {
          const floorThickness = floorThicknessFor(props.floorThickness as string, buildingFloors.length);
          // Throws on a floor outside the building or slabs that overlap
          buildingRooms({
            elevation: building.elevation, height: building.height,
            floors: buildingFloors, floorThickness, label: id,
          });
          (building as any).floors = buildingFloors;
          if (floorThickness.length > 0) (building as any).floorThickness = floorThickness;
        }

        (building as any).nqa1 = props.nqa1 ?? true;
        if (props.material) (building as any).material = props.material;
        building.pressureRating = buildingRatingForWall(buildingSpecOf(building), building.wallThickness);
        this.plantState.components.set(id, building as any);
        console.log(`[Construction] Created building: ${shape}, ${buildingHeight}m tall, ` +
          `${building.wallThickness.toFixed(2)} m wall -> ${building.pressureRating.toFixed(2)} bar rating`);

        // Capture existing components that fall within this building's footprint
        this.deriveBuildingContainment(id);

        break;
      }

      case 'cross-vessel': {
        // Cross-vessel - like a horizontal straight-tube HX with one tube
        // Two flow nodes: inner pipe (hot leg) and annulus (cold, connected to RPV)
        // The outer shell is the pressure boundary; annulus connects to vessel at each end
        const outerDiam = props.outerDiameter || 1.0;   // Default 1m outer diameter
        const innerDiam = props.innerDiameter || 0.5;   // Default 0.5m inner hot leg
        const cvLength = props.length || 3.0;           // Default 3m length
        const pressureRating = props.pressureRating || 150; // Default 150 bar (match typical RPV)
        const orientation = props.orientation || 'horizontal';
        const angle = props.angle || 0;

        const { outerWallThickness, innerWallThickness } =
          crossVesselWalls(pressureRating, outerDiam, innerDiam, props.nqa1 ?? true, props.material);

        // Calculate volumes for simulation
        const outerRadius = outerDiam / 2;
        const innerOuterRadius = innerDiam / 2 + innerWallThickness;
        // Annulus volume = volume between inner pipe outer wall and outer shell inner wall
        const annulusVolume = Math.PI * cvLength * (
          Math.pow(outerRadius - outerWallThickness, 2) - Math.pow(innerOuterRadius, 2)
        );
        // Inner gas volume: the bore the hot-duct insulation leaves
        const insulationThickness = props.innerInsulationThickness ?? 0;
        const insulationConductivity = props.innerInsulationConductivity;
        const gasBore = crossVesselInsulation({ id, innerDiameter: innerDiam,
          innerInsulationThickness: insulationThickness,
          innerInsulationConductivity: insulationConductivity }).gasBore;
        const innerVolume = Math.PI * Math.pow(gasBore / 2, 2) * cvLength;

        // Ports: inner pipe has in/out at each end, annulus has ports at each end
        // Annulus ports must connect with zero-length connections (physically touching)
        const halfLen = cvLength / 2;
        // Inner ports at the center (y=0 is center of inner pipe)
        // Annulus ports at the midpoint of the lower annulus region
        // Lower annulus goes from innerOuterRadius to (outerRadius - outerWallThickness)
        const annulusLowerMidpoint = (innerOuterRadius + (outerRadius - outerWallThickness)) / 2;
        const crossVesselPorts: Port[] = [
          // Inner pipe ports (for hot leg flow) - at center of inner pipe
          { id: `${id}-inner-in`, position: { x: -halfLen, y: 0 }, direction: 'both' },
          { id: `${id}-inner-out`, position: { x: halfLen, y: 0 }, direction: 'both' },
          // Annulus ports (for cold flow from/to RPV) - at midpoint of lower annulus
          { id: `${id}-annulus-1`, position: { x: -halfLen, y: annulusLowerMidpoint }, direction: 'both' },
          { id: `${id}-annulus-2`, position: { x: halfLen, y: annulusLowerMidpoint }, direction: 'both' }
        ];

        // Default fluid state for inner hot leg (hot primary coolant)
        const innerFluid: Fluid = {
          temperature: props.innerTemperature ? props.innerTemperature + 273.15 : 593.15, // Default 320°C
          pressure: (props.innerPressure ?? pressureRating) * 1e5, // Default to pressure rating
          phase: 'liquid',
          quality: 0,
          flowRate: 0
        };

        // Default fluid state for annulus (cold primary coolant)
        const annulusFluid: Fluid = {
          temperature: props.annulusTemperature ? props.annulusTemperature + 273.15 : 565, // Default ~292°C
          pressure: (props.annulusPressure ?? pressureRating) * 1e5,
          phase: 'liquid',
          quality: 0,
          flowRate: 0
        };

        const crossVessel: CrossVesselComponent = {
          id,
          type: 'crossVessel',
          label: props.name || 'Cross-Vessel',
          position: { x: worldX, y: worldY },
          rotation: 0,
          elevation: props.elevation ?? 0,
          outerDiameter: outerDiam,
          wallThickness: outerWallThickness,
          length: cvLength,
          innerDiameter: innerDiam,
          innerWallThickness: innerWallThickness,
          ...(insulationThickness > 0 ? {
            innerInsulationThickness: insulationThickness,
            innerInsulationConductivity: insulationConductivity,
          } : {}),
          pressureRating: pressureRating,
          targetComponentId: props.targetComponentId,
          orientation: orientation,
          angle: angle,
          ports: crossVesselPorts,
          fluid: innerFluid  // fluid property represents the inner hot leg
        };

        // Store additional properties for simulation
        (crossVessel as any).annulusVolume = annulusVolume;
        (crossVessel as any).innerVolume = innerVolume;
        (crossVessel as any).annulusFluid = annulusFluid;

        this.plantState.components.set(id, crossVessel);
        (crossVessel as any).nqa1 = props.nqa1 ?? true;

        console.log(`[Construction] Created cross-vessel: ${outerDiam.toFixed(2)}m outer, ${innerDiam.toFixed(2)}m inner, ${cvLength.toFixed(1)}m long, ${pressureRating} bar`);
        console.log(`[Construction] Cross-vessel volumes: annulus ${annulusVolume.toFixed(2)} m³, inner ${innerVolume.toFixed(2)} m³`);
        break;
      }

      default:
        console.error(`[Construction] Unknown component type: ${config.type}`);
        return null;
    }

    // Structural material from the dialog (pressure-boundary parts only;
    // the walls above were already sized with it)
    if (props.material) {
      const built = this.plantState.components.get(id) as Record<string, any> | undefined;
      if (built) built.material = props.material;
    }

    // Electrical wiring from the dialog (the fields exist only with the
    // electrical model on). Blank = unwired: no field stored.
    {
      const wired = this.plantState.components.get(id) as Record<string, any> | undefined;
      if (wired && props.powerSupply) wired.powerSupplyId = props.powerSupply;
      if (wired && props.insulationThickness > 0) wired.insulationThickness = props.insulationThickness / 1000;
      if (wired && props.traceHeating > 0) wired.traceHeating = props.traceHeating;
      if (wired && props.backupPowerSupply) wired.backupPowerSupplyId = props.backupPowerSupply;
    }

    // Set containedBy if specified (component placed inside a container)
    if (config.containedBy) {
      const component = this.plantState.components.get(id);
      if (component) {
        component.containedBy = config.containedBy;
        console.log(`[Construction] Component '${id}' is contained by '${config.containedBy}'`);
        if (component.type === 'pump') this.primeFromContainer(component as PumpComponent);
      }
    }

    // The part leaves the shelf only now that it is standing in the plant.
    // The type it was CHARGED as has to be the type that was actually built,
    // or the refund on deletion would come back to a different pile.
    const built = this.plantState.components.get(id);
    if (built && stockCharge.kind === 'component' && built.type !== stockCharge.type) {
      throw new Error(
        `[Construction] Palette key '${config.type}' was charged to the ` +
        `'${stockCharge.type}' stock but built a '${built.type}'. Fix ` +
        `PALETTE_TO_STORED in src/game/stock.ts.`);
    }
    // The design the part was built to rides on the component, so a deletion
    // refunds it to the line it came out of and the panels can name it.
    if (built && config.design) built.design = config.design;
    spend(this.plantState, stockCharge);

    console.log(`[Construction] Created component '${id}' of type '${config.type}'`);
    return id;
  }

  createConnectionWithPipe(
    fromPortId: string,
    toPortId: string,
    flowArea: number,
    length: number,
    fromElevation: number,
    toElevation: number,
    pressureRating?: number,  // bar - from the connection dialog's line spec; overrides the endpoint-derived default
    route?: Point[]           // plan polyline drawn in grid view (rendering only)
  ): boolean {
    // Create an intermediate pipe component
    const pipeId = this.generateComponentId('pipe');
    const diameter = Math.sqrt(flowArea * 4 / Math.PI);

    // Find components by searching for which component owns each port
    let fromComponent: ReturnType<typeof this.plantState.components.get> = undefined;
    let toComponent: ReturnType<typeof this.plantState.components.get> = undefined;
    let fromPort: import('../types').Port | undefined = undefined;
    let toPort: import('../types').Port | undefined = undefined;

    for (const [, component] of this.plantState.components) {
      for (const port of component.ports) {
        if (port.id === fromPortId) {
          fromComponent = component;
          fromPort = port;
        }
        if (port.id === toPortId) {
          toComponent = component;
          toPort = port;
        }
      }
      if (fromComponent && toComponent) break;
    }

    if (!fromComponent || !toComponent || !fromPort || !toPort) {
      console.error(`[Construction] Cannot create pipe connection: component or port not found`);
      return false;
    }

    if (this.refuseUnlike(fromComponent, fromPortId, toComponent, toPortId)) return false;

    // Turn pump endpoints toward the new partner BEFORE the pipe is laid
    // out, so the pipe attaches to the final port positions. The dialog's
    // pump-side elevation was computed from the old geometry, so recompute
    // it when the ports move.
    if (fromComponent.type === 'pump' &&
        this.autoOrientPump(fromComponent.id, { pumpPortId: fromPortId, partnerPortId: toPortId })) {
      fromElevation = this.getPortRelativeElevation(fromComponent, fromPort);
    }
    if (toComponent.type === 'pump' &&
        this.autoOrientPump(toComponent.id, { pumpPortId: toPortId, partnerPortId: fromPortId })) {
      toElevation = this.getPortRelativeElevation(toComponent, toPort);
    }

    // Calculate 3D endpoint positions for the pipe
    // In isometric mode, we store both endpoints and project them during rendering
    // Position (x, y) is in the ground plane, elevation is vertical height
    const start = this.pipeAttachmentPoint(fromComponent, fromPort, fromElevation);
    const end = this.pipeAttachmentPoint(toComponent, toPort, toElevation);
    const startX = start.x;
    const startY = start.y;
    const endX = end.x;
    const endY = end.y;
    const startElevation = start.elevation;
    const endElevation = end.elevation;

    // Calculate 3D distance for pipe length
    const dx = endX - startX;
    const dy = endY - startY;
    // Heights are above the ground under each end, and the ground may climb too
    const zStart = terrainHeightAt(this.plantState.terrain, { x: startX, y: startY }) + startElevation;
    const zEnd = terrainHeightAt(this.plantState.terrain, { x: endX, y: endY }) + endElevation;
    const dz = zEnd - zStart;
    const actualDistance = Math.sqrt(dx * dx + dy * dy + dz * dz);

    // Rotation is still needed for 2D mode fallback - calculate in ground plane
    const rotation = Math.atan2(dy, dx);

    // The plan route a chain of pipes is cut along (below): the one drawn, or
    // the one the grid view draws for a single pipe between these two ends
    const startPoint = { x: startX, y: startY };
    const endPoint = { x: endX, y: endY };
    const segments = pipeSegmentCount(zEnd - zStart);
    const drawn = route && route.length >= 2 ? route : undefined;
    const planRoute = drawn ?? pipeRoute({
      position: startPoint, endPosition: endPoint, length: actualDistance, rotation,
    } as PipeComponent);
    // Pipe laid round a corner is as long as the way round, or its links would
    // not reach one another. (One pipe with no route of its own runs straight.)
    const laidDistance = drawn || segments > 1 ? Math.hypot(routeLength(planRoute), dz) : actualDistance;
    const pipeLength = Math.max(length, actualDistance, laidDistance);

    console.log(`[Pipe Positioning Debug]`);
    console.log(`  Start: (${startX.toFixed(2)}, ${startY.toFixed(2)}, elev=${startElevation.toFixed(2)})`);
    console.log(`  End: (${endX.toFixed(2)}, ${endY.toFixed(2)}, elev=${endElevation.toFixed(2)})`);
    console.log(`  3D Distance: ${actualDistance.toFixed(2)}m, Pipe length: ${pipeLength.toFixed(2)}m`);

    // Compute average fluid properties from connected components - unless
    // the run is laid to a pump delivered dry, in which case it is dry too
    const dryAir = this.dryRunAir(fromComponent, toComponent);
    const pipeFluid = dryAir ? dryAir.fluid : this.computeAverageFluid(
      fromComponent, toComponent, fromElevation, toElevation, fromPort, toPort
    );

    // Get pressure rating from connected components - use the higher of the
    // two, resolved per-PORT (a pipe off the SG tube plenum must hold the
    // primary 172 bar, not the 100 bar shell rating).
    const fromPressureRating = this.effectivePressureRating(fromComponent, fromPortId);
    const toPressureRating = this.effectivePressureRating(toComponent, toPortId);
    const pipePressureRating = pressureRating ??
      (Math.max(fromPressureRating, toPressureRating) || 155); // Default 155 bar if neither has rating
    console.log(`[Construction] Auto-pipe rating: ${pressureRating !== undefined
      ? `${pipePressureRating} bar (from line spec)`
      : `max(${fromPressureRating}, ${toPressureRating}) = ${pipePressureRating} bar`}`);

    // The auto-pipe is pipe like any other: it costs the length that is
    // actually laid (the two stub connections that join it to the endpoints
    // carry no length of their own).
    const pipeCharge = chargeForPipe(pipeLength);
    const pipeAffordable = checkCharge(this.plantState, pipeCharge);
    if (!pipeAffordable.ok) {
      this.lastRefusal = pipeAffordable.reason;
      console.warn(`[Construction] ${pipeAffordable.reason}`);
      return false;
    }
    this.lastRefusal = null;
    spend(this.plantState, pipeCharge);

    // A run that climbs is laid as a CHAIN of pipes, each rising no more than
    // AUTO_PIPE_MAX_SEGMENT_RISE (pipe-rules.ts): one well-mixed pipe node
    // sits at mid-run, so water arriving at a tall pipe's low end is priced as
    // if it were already halfway up. Heights are compared ABSOLUTE - the
    // ground under each end plus the elevation above it - because a line from
    // a pump on the sea floor to a pool on its bench climbs the terrain too.
    const terrain = this.plantState.terrain;
    const segmentLength = pipeLength / segments;

    // A pipe between two components that share a container runs inside that
    // container too: a break must release into the container's atmosphere
    // (not the environment) and gauge pressure is relative to the container.
    const commonContainer = this.findCommonContainer(fromComponent, toComponent);
    if (commonContainer) {
      console.log(`[Construction] Auto-pipe '${pipeId}' is contained by '${commonContainer}'`);
    }

    const segmentIds: string[] = [];
    for (let i = 0; i < segments; i++) {
      const id = i === 0 ? pipeId : this.generateComponentId('pipe');
      const f0 = i / segments, f1 = (i + 1) / segments;
      // One pipe keeps exactly what it always had; a chain shares the route
      // out between its links, and climbs evenly along it (as the renderer's
      // slopeRoute draws a pipe)
      const segRoute = segments === 1 ? drawn : sliceRoute(planRoute, f0, f1);
      const a = segments === 1 ? startPoint : segRoute![0];
      const b = segments === 1 ? endPoint : segRoute![segRoute!.length - 1];
      const pipe: PipeComponent = {
        id,
        type: 'pipe',
        label: segments === 1
          ? `Pipe ${fromComponent.id} to ${toComponent.id}`
          : `Pipe ${fromComponent.id} to ${toComponent.id} (${i + 1}/${segments})`,
        position: { x: a.x, y: a.y },
        rotation: segments === 1 ? rotation : Math.atan2(b.y - a.y, b.x - a.x),
        diameter,
        // Sized like any other pipe of this rating (Section VIII, default
        // material) rather than a fixed placeholder
        thickness: designWallThickness({
          pressureBar: pipePressureRating, diameter, measuredOn: 'inner',
          form: 'seamless', nqa1: false, label: `Pipe ${fromComponent.id} to ${toComponent.id}`,
        }),
        length: segmentLength,
        pressureRating: pipePressureRating,
        // Ports at the ends - bidirectional since flow is determined by physics
        ports: [
          { id: `${id}-left`, position: { x: 0, y: 0 }, direction: 'both' },
          { id: `${id}-right`, position: { x: segmentLength, y: 0 }, direction: 'both' },
        ],
        fluid: { ...pipeFluid },
        // 3D endpoint data (elevations above the ground under each end)
        elevation: segments === 1
          ? startElevation
          : zStart + (zEnd - zStart) * f0 - terrainHeightAt(terrain, a),
        endPosition: { x: b.x, y: b.y },
        endElevation: segments === 1
          ? endElevation
          : zStart + (zEnd - zStart) * f1 - terrainHeightAt(terrain, b),
        // Grid view draws the pipe along the route the user laid
        ...(segRoute ? { route: segRoute } : {}),
        ...(dryAir ? { initialNcg: { ...dryAir.initialNcg } } : {})
      };
      if (commonContainer) pipe.containedBy = commonContainer;
      this.plantState.components.set(id, pipe);
      segmentIds.push(id);
    }

    // Pipe is small (height ≈ diameter), connection is at center
    const pipeRelElev = diameter / 2;

    // Stubs: component -> first pipe, pipe -> pipe along the chain, last pipe
    // -> component. Elevations are relative to each component's bottom. None
    // carries a length of its own - the factory gives a stub half of each
    // pipe it joins - so none is charged: the run was charged above, once.
    //
    // The fittings of the run are charged once too, half at each end: left
    // unsaid, every joint would be a line with nozzles and elbows of its own,
    // and a run of three pipes lost four times what the same line laid direct
    // does. The joints inside a chain are plain pipe; their wall friction
    // comes from the length.
    const endLoss = DEFAULT_FORM_LOSS / 2;
    const stub = (from: string, to: string, fromElev: number, toElev: number, loss: number) =>
      this.createConnection(from, to, fromElev, toElev,
        undefined, undefined, undefined, undefined, undefined, loss);
    stub(fromPortId, `${segmentIds[0]}-left`, fromElevation, pipeRelElev, endLoss);
    for (let i = 0; i + 1 < segmentIds.length; i++) {
      stub(`${segmentIds[i]}-right`, `${segmentIds[i + 1]}-left`, pipeRelElev, pipeRelElev, 0);
    }
    stub(`${segmentIds[segmentIds.length - 1]}-right`, toPortId, pipeRelElev, toElevation, endLoss);

    console.log(`[Construction] Created ${segments === 1 ? `pipe '${pipeId}'`
      : `${segments} pipes (${segmentIds.join(', ')}) climbing ${(zEnd - zStart).toFixed(1)} m`} ` +
      `with diameter ${diameter.toFixed(3)}m between components`);
    return true;
  }

  /**
   * What a new run holds when one of its ends is a pump delivered DRY
   * (initialFill 'dry'): the same ambient air the factory fills that casing
   * with, rather than an average of its two ends. It comes off the same yard
   * as the pump and nothing has flooded it yet. Averaging instead handed the
   * run the pump's nominal liquid: a suction line from the sea to a dry pump
   * started FULL OF WATER - 150 m of it hanging from a pump on a 13 m bench
   * drained back and pulled its casing to 0.35 bar, and a drowned pump's
   * casing air was trapped between two water-filled lines for the sea to
   * slam into. A pump that has since primed is 'primed' again (resume.ts
   * re-derives the flag from its casing), so this reads the casing as it is.
   * Null when neither end is a dry pump.
   */
  private dryRunAir(
    ...ends: PlantComponent[]
  ): { fluid: Fluid; initialNcg: { [species: string]: number } } | null {
    const dry = ends.some(c =>
      c.type === 'pump' && (c as { initialFill?: string }).initialFill === 'dry');
    if (!dry) return null;
    const air = ambientAir(this.plantState.ambient);
    return {
      fluid: { temperature: air.temperature, pressure: air.steamPressure, phase: 'vapor', quality: 1, flowRate: 0 },
      initialNcg: { ...air.ncg },
    };
  }

  /**
   * The innermost component that contains both endpoints of a new pipe, if
   * any. Each endpoint's containment chain includes the endpoint itself, so
   * a pipe from a vessel's port to a component nested inside that vessel is
   * correctly placed inside the vessel. Since containment forms a tree, the
   * first element of one chain found in the other is the innermost common
   * container.
   */
  private findCommonContainer(
    a: Record<string, any>,
    b: Record<string, any>
  ): string | undefined {
    const chainOf = (c: Record<string, any>): string[] => {
      const chain: string[] = [c.id];
      const seen = new Set<string>(chain);
      let cur: Record<string, any> | undefined = c;
      while (cur?.containedBy && !seen.has(cur.containedBy)) {
        chain.push(cur.containedBy);
        seen.add(cur.containedBy);
        cur = this.plantState.components.get(cur.containedBy) as Record<string, any> | undefined;
      }
      return chain;
    };
    const bChain = new Set(chainOf(b));
    for (const id of chainOf(a)) {
      // A pipe between two ports of the same component is not inside it
      if (id === a.id && id === b.id) continue;
      if (bChain.has(id)) return id;
    }
    return undefined;
  }

  /**
   * The design pressure a connection at this port must hold. Handles the cases
   * where the rating does not live on the component's top-level pressureRating:
   *  - heat exchangers: tube-side ports use tubePressureRating, shell-side ports
   *    use shellPressureRating (each side has its own design pressure)
   *  - core barrels: no rating of their own, they inherit the parent vessel's
   *  - anything else: its own pressureRating (0 if unrated)
   */
  private effectivePressureRating(component: Record<string, any>, portId: string): number {
    if (component.type === 'heatExchanger') {
      if (portId.includes('tube')) return component.tubePressureRating ?? component.pressureRating ?? 0;
      if (portId.includes('shell')) return component.shellPressureRating ?? component.pressureRating ?? 0;
      return component.pressureRating ?? 0;
    }
    if (component.type === 'coreBarrel' && component.containedBy) {
      const parent = this.plantState.components.get(component.containedBy) as Record<string, any> | undefined;
      if (parent) return (parent.pressureRating as number) ?? (component.pressureRating as number) ?? 0;
    }
    return (component.pressureRating as number) ?? 0;
  }

  /** Two liquids are not piped together. */
  private refuseUnlike(from: PlantComponent, fromPortId: string, to: PlantComponent, toPortId: string): boolean {
    const no = liquidsClash(from, fromPortId, to, toPortId);
    if (no) this.lastRefusal = no;
    return no !== null;
  }

  /** Whether the conditions in a part holding salt or metal are still only
   *  stand-ins: an exchanger's dialog has none to give, and a pump or valve may
   *  be told to match what is upstream. */
  private awaitsConditions(c: PlantComponent, portId: string): boolean {
    if (portCoolant(c, portId) === undefined || !(c.type === 'heatExchanger' || (c as any).matchUpstream)) return false;
    const side = (port: string): boolean => c.type === 'heatExchanger' && port.includes('tube');
    return !this.plantState.connections.some(conn =>
      (conn.fromComponentId === c.id && side(conn.fromPortId) === side(portId)) ||
      (conn.toComponentId === c.id && side(conn.toPortId) === side(portId)));
  }

  /** ...which it takes from the first thing piped to it. */
  private takeConditions(c: PlantComponent, portId: string, other: PlantComponent, otherPortId: string): void {
    const mine = portFluid(c, portId), theirs = portFluid(other, otherPortId);
    if (!this.awaitsConditions(c, portId) || !mine || !theirs) return;
    mine.temperature = theirs.temperature;
    mine.pressure = theirs.pressure;
  }

  createConnection(
    fromPortId: string,
    toPortId: string,
    fromElevation?: number,
    toElevation?: number,
    flowArea?: number,
    length?: number,
    fromPhaseTolerance?: number,
    toPhaseTolerance?: number,
    route?: Point[],   // plan polyline drawn in grid view (rendering only)
    resistanceCoeff?: number   // form loss K; unset = DEFAULT_FORM_LOSS (factory)
  ): boolean {
    // Find components by searching for which component owns each port
    // This is more robust than parsing port IDs, which can have varying formats
    let fromComponent: ReturnType<typeof this.plantState.components.get> = undefined;
    let toComponent: ReturnType<typeof this.plantState.components.get> = undefined;
    let fromPort: ReturnType<typeof Array.prototype.find<import('../types').Port>> = undefined;
    let toPort: ReturnType<typeof Array.prototype.find<import('../types').Port>> = undefined;

    for (const [, component] of this.plantState.components) {
      for (const port of component.ports) {
        if (port.id === fromPortId) {
          fromComponent = component;
          fromPort = port;
        }
        if (port.id === toPortId) {
          toComponent = component;
          toPort = port;
        }
      }
      if (fromComponent && toComponent) break;
    }

    if (!fromComponent || !toComponent) {
      console.error(`[Construction] Cannot create connection: component not found for ports ${fromPortId} / ${toPortId}`);
      return false;
    }

    if (!fromPort || !toPort) {
      console.error(`[Construction] Cannot create connection: port not found`);
      return false;
    }
    if (this.refuseUnlike(fromComponent, fromPortId, toComponent, toPortId)) return false;
    this.takeConditions(fromComponent, fromPortId, toComponent, toPortId);
    this.takeConditions(toComponent, toPortId, fromComponent, fromPortId);

    // Calculate relative elevations if not provided
    // Relative elevation = height above component bottom
    // Pump nozzles and valve ports are physical features of the component,
    // so those elevations always come from the port geometry regardless of
    // what the caller passed (see refreshPinnedConnectionElevations)
    const baseFromElev = hasPinnedPortElevations(fromComponent)
      ? this.getPortRelativeElevation(fromComponent, fromPort)
      : fromElevation ?? this.getPortRelativeElevation(fromComponent, fromPort);
    const baseToElev = hasPinnedPortElevations(toComponent)
      ? this.getPortRelativeElevation(toComponent, toPort)
      : toElevation ?? this.getPortRelativeElevation(toComponent, toPort);
    // A line into a cross-vessel's annulus meets it at the duct's axis; its
    // nozzle is only DRAWN off to one side (annulusNozzleDrawElevation)
    const calcFromElev = fromComponent.type === 'crossVessel' && fromPortId.includes('annulus')
      ? (fromComponent as CrossVesselComponent).outerDiameter / 2
      : baseFromElev;
    const calcToElev = toComponent.type === 'crossVessel' && toPortId.includes('annulus')
      ? (toComponent as CrossVesselComponent).outerDiameter / 2
      : baseToElev;

    // Special handling for cross-vessel annulus connections
    // The cross-vessel must physically touch what it connects to:
    // - First annulus connection: move the cross-vessel so it touches the component
    // - Second annulus connection: resize length and move so both ends touch their components
    let effectiveLength = length;
    const fromIsCrossVesselAnnulus = fromComponent.type === 'crossVessel' && fromPortId.includes('annulus');
    const toIsCrossVesselAnnulus = toComponent.type === 'crossVessel' && toPortId.includes('annulus');

    if (fromIsCrossVesselAnnulus || toIsCrossVesselAnnulus) {
      const crossVessel = (fromIsCrossVesselAnnulus ? fromComponent : toComponent) as any;
      const cvPortId = fromIsCrossVesselAnnulus ? fromPortId : toPortId;
      const otherComponent = fromIsCrossVesselAnnulus ? toComponent : fromComponent;

      // Check if there's already an annulus connection (making this the second one)
      const existingAnnulusConnection = this.plantState.connections.find(conn => {
        const isFromCV = conn.fromComponentId === crossVessel.id && conn.fromPortId.includes('annulus');
        const isToCV = conn.toComponentId === crossVessel.id && conn.toPortId.includes('annulus');
        return isFromCV || isToCV;
      });

      if (existingAnnulusConnection) {
        // Second annulus connection: resize length to span between both connected components
        // Find the first connected component
        const firstConnectedId = existingAnnulusConnection.fromComponentId === crossVessel.id
          ? existingAnnulusConnection.toComponentId
          : existingAnnulusConnection.fromComponentId;
        const firstConnectedPort = existingAnnulusConnection.fromComponentId === crossVessel.id
          ? existingAnnulusConnection.fromPortId
          : existingAnnulusConnection.toPortId;
        const firstComponent = this.plantState.components.get(firstConnectedId);

        if (firstComponent) {
          // Calculate positions of both connected components
          const pos1 = firstComponent.position;
          const pos2 = otherComponent.position;

          // Calculate the distance between the two components
          const dx = pos2.x - pos1.x;
          const dy = pos2.y - pos1.y;
          const distance = Math.sqrt(dx * dx + dy * dy);

          // New length is the distance between the two components
          const newLength = distance;

          // Position cross-vessel at midpoint
          const newPosX = (pos1.x + pos2.x) / 2;
          const newPosY = (pos1.y + pos2.y) / 2;

          console.log(`[Construction] Cross-vessel '${crossVessel.id}' second annulus connection:`);
          console.log(`  - Moving from (${crossVessel.position.x.toFixed(1)}, ${crossVessel.position.y.toFixed(1)}) to (${newPosX.toFixed(1)}, ${newPosY.toFixed(1)})`);
          console.log(`  - Resizing length from ${crossVessel.length.toFixed(2)}m to ${newLength.toFixed(2)}m`);

          crossVessel.position.x = newPosX;
          crossVessel.position.y = newPosY;
          crossVessel.length = newLength;

          // Update port positions to match new length
          const newHalfLen = newLength / 2;
          for (const port of crossVessel.ports) {
            if (port.id.includes('inner-in') || port.id.includes('annulus-1')) {
              port.position.x = -newHalfLen;
            } else if (port.id.includes('inner-out') || port.id.includes('annulus-2')) {
              port.position.x = newHalfLen;
            }
          }

          // Determine which annulus port connects to which component based on position
          // annulus-1 is at -halfLen (left), annulus-2 is at +halfLen (right)
          // We need to ensure the ports point toward the correct components
          const cvToFirst = { x: pos1.x - newPosX, y: pos1.y - newPosY };
          const firstIsOnNegativeSide = cvToFirst.x < 0;

          // If first component is on negative side, annulus-1 should connect to it
          // Otherwise annulus-2 should connect to it
          if ((firstConnectedPort.includes('annulus-1') && !firstIsOnNegativeSide) ||
              (firstConnectedPort.includes('annulus-2') && firstIsOnNegativeSide)) {
            // Need to swap port assignments - but for now just log a warning
            console.log(`  - Note: Port assignment may need manual adjustment`);
          }

          // Recalculate volumes
          const outerRadius = crossVessel.outerDiameter / 2;
          const innerRadius = crossVessel.innerDiameter / 2;
          const innerOuterRadius = innerRadius + crossVessel.innerWallThickness;
          crossVessel.annulusVolume = Math.PI * newLength * (
            Math.pow(outerRadius - crossVessel.wallThickness, 2) - Math.pow(innerOuterRadius, 2)
          );
          crossVessel.innerVolume = Math.PI * Math.pow(crossVesselInsulation(crossVessel).gasBore / 2, 2) * newLength;
        }
      } else {
        // First annulus connection: move cross-vessel so this port touches the other component
        // Determine which end of the cross-vessel is being connected
        const isAnnulus1 = cvPortId.includes('annulus-1');
        const halfLen = crossVessel.length / 2;

        // Move cross-vessel so the connected port is at the other component's position
        // annulus-1 is at -halfLen from center, annulus-2 is at +halfLen from center
        if (isAnnulus1) {
          // Port is at (center.x - halfLen), so center should be at (other.x + halfLen)
          crossVessel.position.x = otherComponent.position.x + halfLen;
          crossVessel.position.y = otherComponent.position.y;
        } else {
          // Port is at (center.x + halfLen), so center should be at (other.x - halfLen)
          crossVessel.position.x = otherComponent.position.x - halfLen;
          crossVessel.position.y = otherComponent.position.y;
        }

        console.log(`[Construction] Cross-vessel '${crossVessel.id}' first annulus connection: moved to (${crossVessel.position.x.toFixed(1)}, ${crossVessel.position.y.toFixed(1)}) to touch '${otherComponent.id}'`);
      }

      // Force connection length to 0 for annulus connections (physically touching)
      effectiveLength = 0;
      console.log(`[Construction] Cross-vessel annulus connection: forcing length to 0 (physically touching)`);
    }

    // The length asked for, that is: a cross-vessel's was decided just above
    const tooShort = effectiveLength !== length ? null : connectionLengthRefusal(this.plantState, {
      fromComponentId: fromComponent.id, fromPortId, toComponentId: toComponent.id, toPortId,
      fromElevation: calcFromElev, toElevation: calcToElev, flowArea, length: effectiveLength,
    });
    if (tooShort) {
      this.lastRefusal = tooShort;
      console.warn(`[Construction] ${fromPortId} -> ${toPortId}: ${tooShort}`);
      return false;
    }

    // The run costs its own length off the pipe racks. Charged here, at the
    // last point where the connection can still be refused without half of
    // it existing; refunded by deleteConnection/deleteComponent.
    const runCharge = chargeForPipe(effectiveLength ?? 0);
    const runAffordable = checkCharge(this.plantState, runCharge);
    if (!runAffordable.ok) {
      this.lastRefusal = runAffordable.reason;
      console.warn(`[Construction] ${runAffordable.reason}`);
      return false;
    }
    this.lastRefusal = null;
    spend(this.plantState, runCharge);

    // Update port connections
    fromPort.connectedTo = toPortId;
    toPort.connectedTo = fromPortId;

    // Auto-detect phase tolerance for condenser outlets (bottom connections)
    // Small tolerance so it draws liquid when there's meaningful liquid present,
    // but switches to mixture/vapor when the hotwell is nearly empty.
    let effectiveFromPhaseTolerance = fromPhaseTolerance;
    if (effectiveFromPhaseTolerance === undefined && fromComponent.type === 'condenser') {
      // Check if this is a bottom port (outlet) - position.y < 0 means bottom of component
      if (fromPort.position.y < 0) {
        effectiveFromPhaseTolerance = 0.01; // Draw liquid if level > 1cm, otherwise mixture
      }
    }

    // Create connection object with elevations and flow properties
    const connection: Connection = {
      fromComponentId: fromComponent.id,
      fromPortId,
      toComponentId: toComponent.id,
      toPortId,
      fromElevation: calcFromElev,
      toElevation: calcToElev,
      fromPhaseTolerance: effectiveFromPhaseTolerance,
      toPhaseTolerance: toPhaseTolerance,
      flowArea: flowArea,
      length: effectiveLength,
      ...(route && route.length >= 2 ? { route } : {}),
      ...(resistanceCoeff !== undefined ? { resistanceCoeff } : {})
    };

    // A pump's suction line points INTO the pump and its discharge OUT of
    // it, whichever end the user started drawing at: the factory applies
    // the pump head along the connection leaving the outlet port, so the
    // orientation is a property of the ports, not of the drawing gesture.
    if (orientConnectionByPumpPorts(connection, this.plantState.components)) {
      console.log(`[Construction] Connection oriented through the pump: ${connection.fromPortId} -> ${connection.toPortId}`);
    }

    this.plantState.connections.push(connection);

    // Turn pump endpoints to face what they're connected to (re-picks the
    // orientation that best matches all of the pump's partners, and updates
    // this connection's pump-side elevation if the ports move)
    if (fromComponent.type === 'pump') this.autoOrientPump(fromComponent.id);
    if (toComponent.type === 'pump') this.autoOrientPump(toComponent.id);

    console.log(`[Construction] Created connection from ${fromPortId} to ${toPortId} (elevations: ${connection.fromElevation?.toFixed(1)}m → ${connection.toElevation?.toFixed(1)}m)`);
    return true;
  }

  /**
   * Pump inlet/outlet port positions (relative to component center) for a
   * given diameter and orientation. Single source of truth for the pump
   * port geometry, matching the transforms the renderer applies:
   * - left-right: inlet bottom, outlet right (default)
   * - right-left: inlet bottom, outlet left (mirrored X)
   * The pump always stands upright; there are no sideways orientations.
   */
  private pumpPortPositions(
    diameter: number,
    orientation: string
  ): { inlet: Point; outlet: Point } {
    const scale = diameter * 1.3; // 30% bigger to match render
    const pumpCasingWidth = scale * 0.75;
    const pumpCasingHeight = scale * 0.5;
    const suctionNozzleHeight = scale * 0.35;
    const inletPipeLength = scale * 0.3;
    const voluteBulge = scale * 0.18;
    const outletPipeLength = scale * 0.45;

    // Total height: motor (0.9) + coupling (0.15) + casing (0.5) + nozzle (0.35)
    const totalHeight = scale * 1.9;
    const motorTop = -totalHeight / 2;
    const couplingBottom = motorTop + scale * 0.9 + scale * 0.15;
    const casingBottom = couplingBottom + pumpCasingHeight;
    const nozzleBottom = casingBottom + suctionNozzleHeight;

    // Base positions (for left-right orientation):
    // Inlet at bottom of inlet pipe, outlet on right side
    const baseInletY = nozzleBottom + inletPipeLength;
    const baseOutletY = couplingBottom + pumpCasingHeight * 0.35;
    const baseOutletX = pumpCasingWidth / 2 + voluteBulge + outletPipeLength;

    switch (orientation) {
      case 'right-left':
        return { inlet: { x: 0, y: baseInletY }, outlet: { x: -baseOutletX, y: baseOutletY } };
      default: // left-right
        return { inlet: { x: 0, y: baseInletY }, outlet: { x: baseOutletX, y: baseOutletY } };
    }
  }

  /** The orientations a pump may hold. Sideways layouts were removed. */
  private static readonly PUMP_ORIENTATIONS = ['left-right', 'right-left'] as const;

  /**
   * Fold a legacy sideways orientation onto the upright orientation whose
   * discharge points the same way (bottom-top rotated the volute to the
   * right, top-bottom to the left). Anything unrecognized becomes the
   * default. Returns null when the value is already valid.
   */
  private static legacyPumpOrientation(orientation: string): string | null {
    if ((ConstructionManager.PUMP_ORIENTATIONS as readonly string[]).includes(orientation)) return null;
    return orientation === 'top-bottom' ? 'right-left' : 'left-right';
  }

  /**
   * Update pump port positions based on current diameter and orientation.
   * Called when ratedFlow or orientation changes.
   */
  private updatePumpPorts(component: PlantComponent): void {
    if (component.type !== 'pump' || !component.ports || component.ports.length < 2) {
      return;
    }

    const orientation = (component as any).orientation || 'left-right';
    const { inlet, outlet } = this.pumpPortPositions(component.diameter, orientation);
    component.ports[0].position = inlet;
    component.ports[1].position = outlet;
    // Stored connection elevations are derived from port geometry, so any
    // connections already attached to the pump must follow the ports
    this.refreshPinnedConnectionElevations(component);
  }

  /**
   * Recompute this component's side of every attached connection's stored
   * elevation from the current port geometry. Pump nozzles and valve ports
   * are physical features of the component (hasPinnedPortElevations), so
   * they always track the ports. Logs when it materially corrects a stored
   * value, so inconsistent preset/save data is visible rather than silently
   * rewritten.
   */
  private refreshPinnedConnectionElevations(component: PlantComponent): void {
    const height = this.getComponentHeight(component);
    const pin = (conn: Connection, side: 'fromElevation' | 'toElevation', portId: string) => {
      const port = component.ports.find(p => p.id === portId);
      if (!port) return;
      const pinned = this.getPortRelativeElevation(component, port);
      const stored = conn[side];
      // Values anywhere on the component's body are the legacy "0 or
      // thereabouts" convention and heal silently, as pumps always have.
      // A stored attachment OUTSIDE the component's physical extent is bad
      // data (it drew the connection line in midair and put phantom gravity
      // head across the fitting) - call it out.
      const lo = Math.min(0, pinned) - 0.01;
      const hi = Math.max(height, pinned) + 0.01;
      if (stored !== undefined && (stored < lo || stored > hi)) {
        console.warn(
          `[Construction] ${component.type} '${component.id}' port '${portId}': stored connection ` +
          `elevation ${stored.toFixed(2)} m is outside the ${height.toFixed(2)} m-tall component - ` +
          `pinning to the port at ${pinned.toFixed(2)} m. To attach this line higher or lower, ` +
          `change the ${component.type}'s own elevation instead.`
        );
      }
      conn[side] = pinned;
    };
    for (const conn of this.plantState.connections) {
      if (conn.fromComponentId === component.id) pin(conn, 'fromElevation', conn.fromPortId);
      if (conn.toComponentId === component.id) pin(conn, 'toElevation', conn.toPortId);
    }
  }

  /**
   * Reconcile a plant loaded straight from JSON (presets, levels, saved
   * configs) with the invariants the interactive construction path maintains:
   * - both endpoint ports of every connection know they are connected
   *   (renderers and Jack's free-port search read port.connectedTo)
   * - pump ports sit on the drawn nozzles for the pump's orientation, and
   *   the orientation faces the pump's connected partners
   */
  /**
   * Give a loaded tank or pool a side nozzle on every plan side it has none
   * on.
   *
   * The plan view has four sides and a player piping into a pool from the
   * south should not have to route round to the east face to do it. Which
   * sides are already taken is read with the SAME rule the grid view reads
   * it with (`portSide`), so a tank built in the app - which already has
   * left and right nozzles at mid-height and top and bottom ones at its ends
   * - gains nothing, while a preset tank carrying a single outlet gains the
   * three sides it is missing.
   *
   * Purely additive: every existing port id, and therefore every existing
   * connection, is untouched. The new ports carry the standard elevation
   * convention (front-view y = 0, i.e. a stored connection elevation of
   * height/2) and declare their plan side, because a nozzle pointing at the
   * viewer has no lateral offset to read one from.
   *
   * A tank drawn as a body of water has no vessel and no nozzle ring - its
   * one port is where a pipe meets the shore - so it is left alone.
   */
  private addMissingSideNozzles(component: PlantComponent): void {
    if (component.type !== 'tank' && component.type !== 'pool') return;
    if (waterBodyOf(component as never)) return;
    const size = getComponentSize(component);
    const taken = new Set<Side>();
    for (const port of component.ports) taken.add(portSide(port, size));

    const prefix = component.type === 'pool' ? `${component.id}-makeup` : component.id;
    const names: Record<Side, string> = component.type === 'pool'
      ? { N: `${prefix}-n`, E: `${prefix}-e`, S: `${prefix}-s`, W: `${prefix}-w` }
      : { N: `${prefix}-north`, E: `${prefix}-east`, S: `${prefix}-south`, W: `${prefix}-west` };
    const halfW = size.width / 2;

    for (const side of ['N', 'E', 'S', 'W'] as Side[]) {
      if (taken.has(side)) continue;
      const id = names[side];
      if (component.ports.some(p => p.id === id)) continue;
      component.ports.push({
        id,
        // North and south face the viewer, so they project onto the
        // centreline; east and west keep their lateral offset so the
        // elevation view still draws them on the shell.
        position: { x: side === 'E' ? halfW : side === 'W' ? -halfW : 0, y: 0 },
        direction: 'both',
        planSide: side,
      });
      console.log(`[Construction] '${component.id}': added ${side} side nozzle '${id}'`);
    }
  }

  normalizeLoadedPlant(): void {
    const portById = new Map<string, Port>();
    for (const [, component] of this.plantState.components) {
      for (const port of component.ports) portById.set(port.id, port);
    }
    for (const conn of this.plantState.connections) {
      const fromPort = portById.get(conn.fromPortId);
      const toPort = portById.get(conn.toPortId);
      if (fromPort) fromPort.connectedTo = conn.toPortId;
      if (toPort) toPort.connectedTo = conn.fromPortId;
    }

    // Pump connections point the way the pump pumps (see
    // connection-orientation.ts). Saves from before this rule - and any
    // hand-written JSON - can carry a suction line drawn from the pump.
    for (const conn of this.plantState.connections) {
      if (orientConnectionByPumpPorts(conn, this.plantState.components)) {
        console.log(`[Construction] Reversed connection ${conn.toComponentId}:${conn.toPortId} -> ` +
          `${conn.fromComponentId}:${conn.fromPortId} to run through its pump inlet -> outlet`);
      }
    }

    // A tank or a pool with a bare plan side gets a nozzle on it.
    for (const [, component] of this.plantState.components) {
      this.addMissingSideNozzles(component);
    }

    for (const [, component] of this.plantState.components) {
      if (component.type !== 'pump' || !(component as any).orientation) continue;
      // Saves from before sideways pumps were dropped stand them back up
      const orientation = (component as any).orientation as string;
      const upright = ConstructionManager.legacyPumpOrientation(orientation);
      if (upright !== null) {
        (component as any).orientation = upright;
        console.log(`[Construction] Pump '${component.id}': legacy orientation '${orientation}' → '${upright}'`);
      }
      this.updatePumpPorts(component);
      this.autoOrientPump(component.id);
    }

    // Valve port elevations are pinned like pump nozzles, but presets and
    // older saves may carry free values (e.g. a 3 m attachment on a 0.2 m
    // valve) - which draws the connection line in midair and puts a phantom
    // gravity head across the valve. Self-heal them, loudly.
    for (const [, component] of this.plantState.components) {
      if (component.type === 'valve') this.refreshPinnedConnectionElevations(component);
    }

    // Gas-fill display state: interactively built components get display
    // moles + volume stamped on their fluid at creation (see the initialNcg
    // handling in createComponent), but preset/saved JSON only carries the
    // bar-partial-pressure specs - so a loaded helium plant rendered its gas
    // spaces steam-white until the simulation's first sync. Mirror the
    // creation-time conversion here. The factory builds simulation ICs from
    // the bar specs directly and the sim sync overwrites these fields from
    // live nodes, so this is display-only.
    for (const [, component] of this.plantState.components) {
      const c = component as any;
      // A BUILDING's own fluid.pressure is the one that is a TOTAL (the
      // factory subtracts the NCG spec from it); every other component's is
      // the steam partial with the gas on top.
      this.applyNcgDisplayFill(c.fluid, c.initialNcg, c.type === 'building');
      if (c.type === 'heatExchanger') this.applyNcgDisplayFill(c.primaryFluid, c.initialNcg);
      if (c.type === 'turbine-generator') this.applyNcgDisplayFill(c.inletFluid, c.initialNcg);
      this.applyNcgDisplayFill(c.annulusFluid, c.annulusInitialNcg);
      this.applyNcgDisplayFill(c.secondaryFluid, c.shellInitialNcg);
      this.applyNcgDisplayFill(c.shellFluid, c.shellInitialNcg);
    }

    this.checkBuildingContainment();
  }

  /**
   * Make every component standing inside building `id`'s footprint contained
   * by it, and release the ones it contained that the footprint no longer
   * covers. Pipes are left alone (a pipe's position is only its start point,
   * which says nothing about where the run goes), and so is anything already
   * inside another container - a core barrel in a vessel belongs to the
   * vessel, whatever the building around both of them does.
   */
  private deriveBuildingContainment(id: string): void {
    const building = this.plantState.components.get(id) as Record<string, any> | undefined;
    if (!building || building.type !== 'building') {
      throw new Error(`[Construction] deriveBuildingContainment: '${id}' is not a building`);
    }
    for (const [compId, comp] of this.plantState.components) {
      if (compId === id || comp.type === 'building' || comp.type === 'pipe') continue;
      const inside = insideBuildingFootprint(building as BuildingGeometry, comp.position.x, comp.position.y);
      if (comp.containedBy === id && !inside) {
        delete comp.containedBy;
        console.log(`[Construction] Component '${compId}' is outside building '${id}' now - no longer contained by it`);
      } else if (!comp.containedBy && inside) {
        comp.containedBy = id;
        console.log(`[Construction] Component '${compId}' is now contained by building '${id}'`);
      }
    }
  }

  /**
   * Re-derive what a building's shape and dimensions decide, after an edit:
   * where its wall ports sit, the room its gas has (the same gas in a
   * different room - partial pressures kept, moles scaled with the volume),
   * and which components stand inside it. The simulation factory reads the
   * shape and dimensions directly, so its volume follows on the next build.
   */
  private applyBuildingGeometry(id: string, building: Record<string, any>): void {
    const positions = buildingWallPortPositions(id, building);
    for (const port of (building.ports ?? []) as Port[]) {
      const p = positions[port.id];
      if (p) port.position = p;
    }
    const volume = buildingFootprint(building).area * (building.height || 25);
    const fluid = building.fluid as Fluid | undefined;
    if (fluid) {
      if (fluid.ncg && fluid.volume && fluid.volume > 0) {
        const k = volume / fluid.volume;
        for (const species of ALL_GAS_SPECIES) {
          const n = fluid.ncg[species as GasSpecies];
          if (n) fluid.ncg[species as GasSpecies] = n * k;
        }
      }
      fluid.volume = volume;
    }
    this.deriveBuildingContainment(id);
  }

  /**
   * Complain about components that claim to be inside a building but whose
   * plan position falls outside its footprint. The renderer draws them where
   * their coordinates say, so they appear standing outside the building they
   * are simulated as being inside - and nothing else catches it, because
   * containment is a stored field rather than a derived one.
   */
  private checkBuildingContainment(): void {
    for (const [id, component] of this.plantState.components) {
      const containerId = component.containedBy;
      if (!containerId) continue;
      const building = this.plantState.components.get(containerId) as Record<string, any> | undefined;
      if (!building || building.type !== 'building') continue;

      if (insideBuildingFootprint(building as BuildingGeometry, component.position.x, component.position.y)) continue;
      const { halfW, halfD } = buildingFootprint(building);

      console.error(
        `[Construction] '${id}' (${component.label || component.type}) is marked contained by ` +
        `building '${containerId}' but sits OUTSIDE its footprint: position ` +
        `(${component.position.x}, ${component.position.y}) vs building ` +
        `(${building.position.x}, ${building.position.y}) ${building.shape || 'cylinder'} ` +
        `${halfW * 2}x${halfD * 2} m. It will be drawn outside the building it is simulated inside - ` +
        `move it into the footprint or clear its containedBy.`
      );
    }
  }

  /**
   * Convert a bar-partial-pressure NCG spec to display moles on a fluid, the
   * same n = P·V/(R·T) conversion createComponent applies for interactively
   * built components. The renderer recovers P_ncg = nRT/V with the same V it
   * finds on the fluid, so any consistent positive volume yields the correct
   * color; we use the fluid's own volume if set, else 1 m³. Fluids that
   * already carry moles (live sync data, or saves that captured it) are left
   * untouched.
   */
  private applyNcgDisplayFill(
    fluid: Fluid | undefined,
    spec: Record<string, number> | undefined,
    pressureIsTotal = false
  ): void {
    if (!fluid || !spec || fluid.ncg) return;
    if (!Object.values(spec).some(p => p > 0)) return;
    const V = fluid.volume && fluid.volume > 0 ? fluid.volume : 1; // m³
    const R = 8.314; // J/(mol·K)
    const T = fluid.temperature || 300; // K
    const ncg = emptyGasComposition();
    let ncgTotalPa = 0;
    for (const species of ALL_GAS_SPECIES) {
      const P_bar = spec[species];
      if (P_bar && P_bar > 0) {
        ncg[species as GasSpecies] = (P_bar * 1e5 * V) / (R * T);
        ncgTotalPa += P_bar * 1e5;
      }
    }
    fluid.ncg = ncg;
    fluid.volume = V;
    // Say which pressure fluid.pressure is, or the renderer has to guess.
    // Everywhere but a building it is the initial-condition STEAM partial and
    // the gas above is on top of it; the guess used to be the other way round,
    // so a water tank at 17 mbar of steam under a bar of air had the air
    // subtracted out to -0.98 bar, threw out of the steam tables mid-frame,
    // and stopped the canvas for the rest of the session.
    // The building floor is the factory's own (see its `building` branch):
    // the picture has to show what the simulation is about to be built with.
    fluid.steamPressure = pressureIsTotal
      ? Math.max(fluid.pressure - ncgTotalPa, MIN_STEAM_PRESSURE_PA)
      : fluid.pressure;
  }

  /**
   * Re-orient a pump so its ports face the components it is connected to.
   * Each candidate orientation is scored by the total squared distance from
   * the pump's ports to their connected partner ports (horizontal X plus
   * absolute port elevation - the same coordinates connection elevations are
   * stored in), over every connection touching the pump; the best one wins.
   * Ties keep the current orientation. Port positions and the pump-side
   * stored elevations of its connections are refreshed on a change.
   *
   * `pending` names an attachment that doesn't exist as a connection yet,
   * for calling this before the connection object is created.
   *
   * Pumps without an orientation property (legacy saves and the auto-created
   * condensate pump, which have ad-hoc port layouts that pumpPortPositions
   * doesn't describe) are left alone.
   */
  autoOrientPump(
    pumpId: string,
    pending?: { pumpPortId: string; partnerPortId: string }
  ): boolean {
    const pump = this.plantState.components.get(pumpId);
    if (!pump || pump.type !== 'pump' || !(pump as any).orientation) return false;
    if (!pump.ports || pump.ports.length < 2) return false;

    // Collect the world position (x, absolute elevation) of every partner
    // port connected to the pump, tagged with which pump port it uses
    const attachments: Array<{ pumpPortId: string; partnerX: number; partnerElev: number }> = [];
    const addAttachment = (pumpPortId: string, partnerComponentId: string, partnerPortId: string) => {
      if (partnerComponentId === pumpId) return; // ignore self-connections
      const partner = this.plantState.components.get(partnerComponentId);
      const port = partner?.ports.find(p => p.id === partnerPortId);
      if (!partner || !port) return;
      const cos = Math.cos(partner.rotation || 0);
      const sin = Math.sin(partner.rotation || 0);
      attachments.push({
        pumpPortId,
        partnerX: partner.position.x + port.position.x * cos - port.position.y * sin,
        partnerElev: ((partner as any).elevation ?? 0) + this.getPortRelativeElevation(partner, port),
      });
    };

    for (const conn of this.plantState.connections) {
      if (conn.fromComponentId === pumpId) {
        addAttachment(conn.fromPortId, conn.toComponentId, conn.toPortId);
      } else if (conn.toComponentId === pumpId) {
        addAttachment(conn.toPortId, conn.fromComponentId, conn.fromPortId);
      }
    }
    if (pending) {
      for (const [, comp] of this.plantState.components) {
        const port = comp.ports.find(p => p.id === pending.partnerPortId);
        if (port) {
          addAttachment(pending.pumpPortId, comp.id, port.id);
          break;
        }
      }
    }
    if (attachments.length === 0) return false;

    const pumpElev = (pump as any).elevation ?? 0;
    const halfH = this.getComponentHeight(pump) / 2;
    const outletId = pump.ports[1].id;

    const score = (orientation: string): number => {
      const pos = this.pumpPortPositions(pump.diameter, orientation);
      let total = 0;
      for (const a of attachments) {
        const p = a.pumpPortId === outletId ? pos.outlet : pos.inlet;
        const dx = (pump.position.x + p.x) - a.partnerX;
        const dv = (pumpElev + (halfH - p.y)) - a.partnerElev;
        total += dx * dx + dv * dv;
      }
      return total;
    };

    const current = (pump as any).orientation as string;
    // A legacy sideways orientation is not a candidate to keep, so it never
    // gets the tie-breaking advantage the current orientation otherwise has.
    const keepable = ConstructionManager.legacyPumpOrientation(current) === null;
    let best = keepable ? current : '';
    let bestScore = keepable ? score(current) : Infinity;
    for (const candidate of ConstructionManager.PUMP_ORIENTATIONS) {
      const s = score(candidate);
      if (s < bestScore - 1e-9) {
        best = candidate;
        bestScore = s;
      }
    }
    if (best === current || !best) return false;

    (pump as any).orientation = best;
    this.updatePumpPorts(pump);
    console.log(`[Construction] Auto-oriented pump '${pumpId}': ${current} → ${best}`);
    return true;
  }

  /**
   * Calculate the elevation of a port relative to the component's bottom.
   * Port position.y is relative to component center, with negative Y = top.
   * Returns: height above component bottom in meters
   */
  /**
   * Where a new auto-pipe should attach to a component, as ground-plane
   * (x, y) plus absolute elevation - matching where the renderer draws the
   * port, so the pipe visually meets the connection line's endpoint.
   *
   * Non-pipe components are drawn with their local frame rotated in SCREEN
   * space (canvas.getPortScreenPosition): the rotated local x becomes a
   * horizontal (world x) offset and the rotated local y reads as height,
   * never as world depth. Stored connection elevations keep the unrotated
   * height/2 - port.y convention, so the user's offset from that default is
   * applied on top of the drawn-port elevation.
   *
   * Pipes rotate in the ground plane instead and carry exact 3D endpoint
   * data, so their ports attach at the stored endpoints (elevation is the
   * centerline, which is where the renderer puts the pipe's port).
   */
  private pipeAttachmentPoint(
    component: PlantComponent,
    port: Port,
    connElevation: number
  ): { x: number; y: number; elevation: number } {
    if (component.type === 'pipe') {
      const pipe = component as PipeComponent;
      if (pipe.endPosition && pipe.endElevation !== undefined) {
        const isAtEnd = port.position.x > pipe.length / 2;
        return isAtEnd
          ? { x: pipe.endPosition.x, y: pipe.endPosition.y, elevation: pipe.endElevation }
          : { x: pipe.position.x, y: pipe.position.y, elevation: pipe.elevation ?? 0 };
      }
      // Legacy pipe without endpoint data: its rotation IS a ground-plane
      // angle, so rotate the port offset in the world plane
      const cos = Math.cos(component.rotation);
      const sin = Math.sin(component.rotation);
      return {
        x: component.position.x + port.position.x * cos - port.position.y * sin,
        y: component.position.y + port.position.x * sin + port.position.y * cos,
        elevation: ((component as any).elevation ?? 0) + connElevation,
      };
    }

    const cos = Math.cos(component.rotation);
    const sin = Math.sin(component.rotation);
    const halfH = this.getComponentHeight(component) / 2;
    // Screen-space rotation: rotated local y is drawn as height
    const drawnRelElev = halfH - (port.position.x * sin + port.position.y * cos);
    const defaultRelElev = halfH - port.position.y;
    return {
      x: component.position.x + port.position.x * cos - port.position.y * sin,
      y: component.position.y,
      elevation: ((component as any).elevation ?? 0) + drawnRelElev + (connElevation - defaultRelElev),
    };
  }

  private getPortRelativeElevation(component: PlantComponent, port: Port): number {
    const height = this.getComponentHeight(component);
    // Port y is relative to center: -halfHeight = top, +halfHeight = bottom
    // Relative elevation (from component bottom) = height/2 - port.y
    // This gives: top port (y = -h/2) → h/2 - (-h/2) = h (top of component)
    //             bottom port (y = +h/2) → h/2 - h/2 = 0 (bottom)
    //             middle port (y = 0) → h/2 (middle)
    return (height / 2) - port.position.y;
  }

  /**
   * Get the next component ID number that will be assigned (without incrementing).
   * Used for generating default component names that match their IDs.
   */
  getNextIdNumber(): number {
    let maxExistingId = 0;
    for (const componentId of this.plantState.components.keys()) {
      const match = componentId.match(/^[a-z]+-(\d+)/);
      if (match) {
        const idNum = parseInt(match[1], 10);
        if (idNum > maxExistingId) {
          maxExistingId = idNum;
        }
      }
    }
    return Math.max(this.nextComponentId, maxExistingId + 1);
  }

  private generateComponentId(type: string): string {
    // Three letters is enough to tell every other type apart; 'pool' would
    // become 'poo', which is not a name anyone wants on their plant.
    // 'war' for a warehouse reads as something else entirely.
    const prefix = type === 'pool' ? 'pool'
      : type === 'ice-condenser' ? 'ice'
      : type === 'recombiner' ? 'par'
      : type === 'warehouse' ? 'wh'
      : type.substring(0, 3);
    const nextId = this.getNextIdNumber();
    this.nextComponentId = nextId + 1;
    return `${prefix}-${nextId}`;
  }

  exportToSimulation(): any {
    // TODO: Convert plant state to simulation state
    // This will need to create flow nodes, thermal nodes, pumps, etc.
    console.log('[Construction] Export to simulation not yet implemented');
    return null;
  }

  /**
   * Compute average fluid properties for a pipe connecting two components.
   * Takes into account connection elevation to determine if we're in vapor/liquid space
   * for two-phase components.
   * If only one side has a valid fluid state, uses that side's fluid.
   * If neither has a valid fluid state, uses a default.
   */
  private computeAverageFluid(
    fromComponent: PlantComponent,
    toComponent: PlantComponent,
    fromElevation: number,
    toElevation: number,
    fromPort?: Port,
    toPort?: Port
  ): Fluid {
    // Default fluid if neither component has a valid state
    const defaultFluid: Fluid = {
      temperature: 300,
      pressure: 101325,  // 1 atm
      phase: 'liquid',
      quality: 0,
      flowRate: 0
    };

    // Get fluid properties at each end, considering elevation and port
    // These return null if no valid fluid state exists
    const fromFluid = this.getFluidAtElevation(fromComponent, fromElevation, fromPort);
    const toFluid = this.getFluidAtElevation(toComponent, toElevation, toPort);

    // Salt or metal at both ends (two liquids were refused): a run is full
    // unless both of its ends are in the gas over it
    const plain = fromPort && toPort && portCoolant(fromComponent, fromPort.id);
    if (plain) {
      const a = fromFluid ?? portFluid(fromComponent, fromPort.id)!, b = toFluid ?? portFluid(toComponent, toPort.id)!;
      const gas = a.phase === 'vapor' && b.phase === 'vapor';
      const waits = [this.awaitsConditions(fromComponent, fromPort.id), this.awaitsConditions(toComponent, toPort.id)];
      const share = waits[0] === waits[1] ? 0.5 : waits[0] ? 0 : 1;     // of the first
      const mix = (x: number, y: number): number => share * x + (1 - share) * y;
      return {
        coolant: plain, temperature: mix(a.temperature, b.temperature), pressure: mix(a.pressure, b.pressure),
        phase: gas ? 'vapor' : 'liquid', quality: gas ? 1 : 0, flowRate: 0,
      };
    }

    // If only one side has valid fluid, use that side entirely
    if (!fromFluid && !toFluid) {
      console.warn(`[Pipe Fluid] FALLBACK: neither ${fromComponent.id} nor ${toComponent.id} has a valid fluid state; auto-pipe defaults to 300K liquid at 1 atm`);
      return defaultFluid;
    }
    if (!fromFluid) {
      console.log(`[Pipe Fluid] Only 'to' component has fluid, using: ${toFluid!.temperature.toFixed(0)}K ${toFluid!.phase}`);
      return { ...toFluid!, flowRate: 0 };
    }
    if (!toFluid) {
      console.log(`[Pipe Fluid] Only 'from' component has fluid, using: ${fromFluid.temperature.toFixed(0)}K ${fromFluid.phase}`);
      return { ...fromFluid, flowRate: 0 };
    }

    // Same single phase on both sides: inherit averaged T and P directly so the
    // pipe starts in pressure equilibrium with its neighbors. The u-v averaging
    // below runs through saturated correlations, which discards the real pressure
    // of subcooled/superheated neighbors (a pipe between two 155-bar liquid nodes
    // would init near saturation pressure, or even two-phase -> water hammer at t=0).
    if (fromFluid.phase === toFluid.phase && fromFluid.phase !== 'two-phase') {
      const avgT = (fromFluid.temperature + toFluid.temperature) / 2;
      const avgP = (fromFluid.pressure + toFluid.pressure) / 2;
      console.log(`[Pipe Fluid] Both sides ${fromFluid.phase}: inheriting avg T=${avgT.toFixed(0)}K, P=${(avgP / 1e5).toFixed(1)} bar`);
      return {
        temperature: avgT,
        pressure: avgP,
        phase: fromFluid.phase,
        quality: fromFluid.phase === 'vapor' ? 1 : 0,
        flowRate: 0
      };
    }

    // Mixed phases - average specific internal energy (u) and specific volume (v)
    // This is thermodynamically correct, as opposed to averaging T and P directly

    // Helper to compute u and v from fluid state
    const getUV = (fluid: Fluid): { u: number; v: number } => {
      const T = fluid.temperature;
      const q = fluid.quality ?? 0;

      if (fluid.phase === 'two-phase') {
        // Two-phase: interpolate between saturated liquid and vapor
        const u_f = saturatedLiquidEnergy(T);
        const u_g = saturatedVaporEnergy(T);
        const u = u_f + q * (u_g - u_f);

        const rho_f = saturatedLiquidDensity(T);
        const rho_g = saturatedVaporDensity(T);
        const v_f = 1 / rho_f;
        const v_g = 1 / rho_g;
        const v = v_f + q * (v_g - v_f);

        return { u, v };
      } else if (fluid.phase === 'vapor') {
        // Superheated vapor: approximate u from saturated vapor energy
        // For superheated steam, u increases roughly linearly with T above saturation
        const u = saturatedVaporEnergy(T);
        const rho = saturatedVaporDensity(T);
        const v = 1 / rho;
        return { u, v };
      } else {
        // Subcooled liquid: approximate u from saturated liquid energy
        const u = saturatedLiquidEnergy(T);
        const rho = saturatedLiquidDensity(T);
        const v = 1 / rho;
        return { u, v };
      }
    };

    const fromUV = getUV(fromFluid);
    const toUV = getUV(toFluid);

    // Average u and v
    const avgU = (fromUV.u + toUV.u) / 2;
    const avgV = (fromUV.v + toUV.v) / 2;

    // Use calculateState to derive T, P, phase, quality from averaged u and v
    // calculateState takes (mass, U_total, V_total), so we use unit mass (1 kg)
    const state = calculateState(1, avgU, avgV);

    console.log(`[Pipe Fluid] From: ${fromFluid.temperature.toFixed(0)}K ${fromFluid.phase} (u=${fromUV.u.toFixed(0)}, v=${fromUV.v.toFixed(4)}), ` +
                `To: ${toFluid.temperature.toFixed(0)}K ${toFluid.phase} (u=${toUV.u.toFixed(0)}, v=${toUV.v.toFixed(4)}), ` +
                `Avg: ${state.temperature.toFixed(0)}K ${state.phase} (u=${avgU.toFixed(0)}, v=${avgV.toFixed(4)})`);

    return {
      temperature: state.temperature,
      pressure: state.pressure,
      phase: state.phase,
      quality: state.quality ?? 0,
      flowRate: 0
    };
  }

  /**
   * Get the fluid properties at a specific elevation within a component.
   * For two-phase components, high elevation = vapor space, low elevation = liquid space.
   * For components with inlet/outlet fluids (turbines, pumps), uses the appropriate fluid
   * based on which port is being connected.
   * Returns null if the component has no valid fluid state.
   */
  private getFluidAtElevation(component: PlantComponent, elevation: number, port?: Port): Fluid | null {
    // Check for inlet/outlet fluids (turbines, pumps, etc.)
    // These components have separate inlet and outlet conditions
    const compAny = component as any;
    if (compAny.inletFluid || compAny.outletFluid) {
      // Determine which fluid to use based on port direction or ID
      const isOutletPort = port?.direction === 'out' || port?.id?.includes('outlet');

      if (isOutletPort && compAny.outletFluid) {
        console.log(`[getFluidAtElevation] ${component.id}: using outletFluid (port: ${port?.id})`);
        return compAny.outletFluid;
      } else if (compAny.inletFluid) {
        console.log(`[getFluidAtElevation] ${component.id}: using inletFluid (port: ${port?.id})`);
        return compAny.inletFluid;
      }
    }

    if (!component.fluid) {
      console.log(`[getFluidAtElevation] ${component.id}: no fluid defined, returning null`);
      return null;
    }

    const fluid = component.fluid;
    const componentHeight = this.getComponentHeight(component);
    const fillLevel = this.getComponentFillLevel(component);
    const liquidLevelHeight = fillLevel * componentHeight;

    console.log(`[getFluidAtElevation] ${component.id}: phase=${fluid.phase}, fillLevel=${fillLevel.toFixed(2)}, ` +
                `height=${componentHeight.toFixed(1)}m, liquidLevel=${liquidLevelHeight.toFixed(1)}m, ` +
                `connectionElev=${elevation.toFixed(1)}m`);

    // For non-two-phase, just return the fluid as-is
    if (fluid.phase !== 'two-phase') {
      console.log(`[getFluidAtElevation] ${component.id}: not two-phase, returning as-is: ${fluid.phase}`);
      return fluid;
    }

    if (fluid.coolant) {
      const gas = elevation > liquidLevelHeight;
      return { ...fluid, phase: gas ? 'vapor' : 'liquid', quality: gas ? 1 : 0, flowRate: 0 };
    }

    // For two-phase: determine if we're in vapor or liquid space based on elevation
    // If elevation is above liquid level, we're in vapor space
    if (elevation > liquidLevelHeight) {
      // Return saturated vapor properties
      const T_sat = saturationTemperature(fluid.pressure);
      console.log(`[getFluidAtElevation] ${component.id}: elev ${elevation.toFixed(1)} > liquidLevel ${liquidLevelHeight.toFixed(1)} -> VAPOR`);
      return {
        temperature: T_sat,
        pressure: fluid.pressure,
        phase: 'vapor',
        quality: 1,
        flowRate: 0
      };
    } else {
      // Return saturated liquid properties
      const T_sat = saturationTemperature(fluid.pressure);
      console.log(`[getFluidAtElevation] ${component.id}: elev ${elevation.toFixed(1)} <= liquidLevel ${liquidLevelHeight.toFixed(1)} -> LIQUID`);
      return {
        temperature: T_sat,
        pressure: fluid.pressure,
        phase: 'liquid',
        quality: 0,
        flowRate: 0
      };
    }
  }

  /**
   * A pump put INSIDE something - a pump pit, a tank, the sea - starts with
   * what it stands in. If its casing is under the container's liquid surface
   * it is full of that liquid (primed), at the pressure of the depth its
   * casing top stands at; one standing above the surface keeps the fill its
   * design gives it (a dry casing holds air). Its open nozzles face that same
   * container (factory: openPumpPortsToAir), so this is only the state it
   * starts from - a casing half in the water fills or drains from there.
   */
  private primeFromContainer(pump: PumpComponent): void {
    const container = pump.containedBy ? this.plantState.components.get(pump.containedBy) : undefined;
    if (!container?.fluid) return;
    const terrain = this.plantState.terrain;
    const containerBase = terrainHeightAt(terrain, container.position) + (container.elevation ?? 0);
    const surface = containerBase +
      this.getComponentFillLevel(container) * this.getComponentHeight(container);
    // The casing top is its highest nozzle (the discharge, on a standard
    // top-discharge pump), at the pinned height/2 - port.y
    const h = getComponentVisualHeight(pump);
    const casingTop = terrainHeightAt(terrain, pump.position) + (pump.elevation ?? 0) +
      Math.max(...pump.ports.map(p => h / 2 - p.position.y));
    if (!(casingTop < surface)) {
      console.log(`[Construction] Pump '${pump.id}' stands above the liquid in '${container.id}' ` +
        `(casing top ${casingTop.toFixed(2)} m, surface ${surface.toFixed(2)} m): keeps its ` +
        `${pump.initialFill ?? 'primed'} casing`);
      return;
    }
    // Pressure over the liquid is the steam plus any gas above it (partial
    // pressures in bar, the IC convention - resume.ts); buildings alone store
    // their TOTAL in fluid.pressure. Below the surface, the column on top.
    const T = container.fluid.temperature;
    let overLiquid = container.fluid.pressure;
    const ncg = (container as Record<string, any>).initialNcg as Record<string, number> | undefined;
    if (ncg && container.type !== 'building') {
      for (const bar of Object.values(ncg)) overLiquid += bar * 1e5;
    }
    const pressure = overLiquid + saturatedLiquidDensity(T) * 9.81 * (surface - casingTop);
    pump.fluid = { temperature: T, pressure, phase: 'liquid', quality: 0, flowRate: 0 };
    delete (pump as Record<string, any>).initialNcg;
    pump.initialFill = 'primed';
    console.log(`[Construction] Pump '${pump.id}' stands in the liquid of '${container.id}': primed at ` +
      `${(T - 273.15).toFixed(1)} C, ${(pressure / 1e5).toFixed(3)} bar ` +
      `(${(surface - casingTop).toFixed(2)} m under the surface)`);
  }

  private getComponentHeight(component: PlantComponent): number {
    // Must match the renderer's height convention exactly — connection
    // elevations computed here are compared against the drawn port
    // positions when rendering, and any disagreement visually detaches
    // connection lines from the component's nozzles.
    return getComponentVisualHeight(component);
  }

  private getComponentFillLevel(component: PlantComponent): number {
    // Get fill level (0-1) for liquid level calculation
    if ('fillLevel' in component) {
      return (component as TankComponent).fillLevel;
    }
    // Default: assume full for single-phase, or 50% for two-phase
    if (component.fluid?.phase === 'two-phase') {
      // Estimate from quality: low quality = mostly liquid = high fill
      const quality = component.fluid.quality ?? 0.5;
      return 1 - quality;  // Rough approximation
    }
    return 1; // Assume full
  }


  // -------------------------------------------------------------------------
  // Ground pipe (the grid's pipe tool)
  // -------------------------------------------------------------------------

  /**
   * Lay a run of pipe on open ground along a drawn plan route, then join
   * whichever of its two loose ends land on something.
   *
   * Charging rule, stated once and enforced here:
   *  - GROUND pipe costs its own route length off `pipeMeters`, once,
   *    through the same `createComponent` path every other part uses.
   *  - the joins it makes are ZERO-length connections. The ends are
   *    physically touching - there is no pipe between them - so an
   *    auto-connection costs nothing and nothing is charged twice.
   *  - a run drawn PORT to PORT is unchanged: it is a connection (or an
   *    auto-pipe) charged by the length the dialog confirms.
   *
   * Returns null when the run could not be built (an unaffordable charge is
   * the usual reason; `takeRefusal` carries the message).
   */
  layGroundPipe(properties: Record<string, any>, route: Point[]): { id: string; joined: number } | null {
    if (!route || route.length < 2) {
      console.error(`[Construction] layGroundPipe needs a route of at least two points, got ` +
        `${route ? route.length : 'none'}.`);
      return null;
    }
    const length = routeLength(route);
    if (!(length > 0)) {
      console.error(`[Construction] layGroundPipe was given a zero-length route: ${JSON.stringify(route)}`);
      return null;
    }
    const id = this.createComponent({
      type: 'pipe',
      name: properties.name ?? 'Pipe',
      position: { x: route[0].x, y: route[0].y },
      properties: { ...properties, length, route },
    });
    if (!id) return null;

    const pipe = this.plantState.components.get(id) as PipeComponent;
    let joined = 0;
    const bore = pipe.diameter || 0.3;
    const flowArea = Math.PI * (bore / 2) * (bore / 2);
    const joins = findFreeEndJoins(this.plantState, pipe);

    // A run that lands on something starts at THAT thing's conditions rather
    // than at the tool's cold, atmospheric default. Splicing a section into a
    // hot loop and having it appear full of 25 C water would be a step change
    // nobody asked for; a section on open ground keeps what it was given.
    // (Same IC conventions as the factory: `fluid.pressure` is the steam
    // partial pressure and `initialNcg` rides on top - see resume.ts.)
    // A pipe of the same line it will be fused into (fuseLaidPipe) is the
    // neighbour that counts: the run becomes part of that very volume.
    // Joins come start-end first, the order fusionPartner looks in.
    const neighbour = joins.find(j => j.join.component.type === 'pipe' &&
        this.sameLine(pipe, j.join.component as PipeComponent))?.join.component
      ?? (joins.length > 0 ? joins[0].join.component : undefined);
    // ...except a run that lands on a pump delivered dry: dry like the pump
    const dryAir = this.dryRunAir(...joins.map(j => j.join.component));
    if (dryAir) {
      pipe.fluid = dryAir.fluid;
      pipe.initialNcg = dryAir.initialNcg;
      console.log(`[Construction] Ground pipe '${id}' is laid to a dry pump: it starts dry (ambient air)`);
    } else if (neighbour?.fluid && liquidsClash(pipe, '', neighbour, '') === null) {
      pipe.fluid = { ...neighbour.fluid, flowRate: 0 };
      const ncg = (neighbour as Record<string, any>).initialNcg;
      if (ncg) (pipe as Record<string, any>).initialNcg = { ...ncg };
      console.log(`[Construction] Ground pipe '${id}' starts at '${neighbour.id}' conditions: ` +
        `${(pipe.fluid.pressure / 1e5).toFixed(2)} bar, ${(pipe.fluid.temperature - 273.15).toFixed(1)} C, ` +
        `${pipe.fluid.phase}`);
    }

    for (const { end, join } of joins) {
      // The two ends touch, so the joining connection states no length of its
      // own - and therefore costs nothing, and takes its run from the pipe
      // (stated as 0, the solver read it as its 10 m default). Its elevation on the pipe side is the
      // pipe's centreline, as an auto-pipe's stub connections use.
      const ok = this.createConnection(
        end.port.id, join.port.id, bore / 2, undefined, flowArea);
      if (ok) joined++;
    }
    if (joined > 0) {
      console.log(`[Construction] Ground pipe '${id}' joined ${joined} free end(s) on contact`);
    }
    return { id, joined };
  }

  /** Two pipes that are the same line: one could carry on as the other. */
  /** Absolute height of the end of `pipe` AWAY from `jointPort`. */
  private farEndHeight(pipe: PipeComponent, jointPort: Port): number {
    const jointAtEnd = jointPort.position.x > pipe.length / 2;
    const point = jointAtEnd ? pipe.position : (pipe.endPosition ?? pipe.position);
    const elevation = jointAtEnd ? (pipe.elevation ?? 0) : (pipe.endElevation ?? pipe.elevation ?? 0);
    return terrainHeightAt(this.plantState.terrain, point) + elevation;
  }

  private sameLine(a: PipeComponent, b: PipeComponent): boolean {
    const x = a as Record<string, any>, y = b as Record<string, any>;
    return a.diameter === b.diameter && a.thickness === b.thickness &&
      a.pressureRating === b.pressureRating && a.containedBy === b.containedBy &&
      (x.roughness ?? ROUGHNESS_COMMERCIAL_STEEL) === (y.roughness ?? ROUGHNESS_COMMERCIAL_STEEL) && !!x.nqa1 === !!y.nqa1 &&
      (x.material ?? DEFAULT_MATERIAL) === (y.material ?? DEFAULT_MATERIAL);
  }

  /**
   * The pipe a laid run carries on from: another pipe of the same line
   * butted against it through a zero-length joint (two ends touching, no
   * run between them). The run's START end is looked at first - that is the
   * end the user drew from - then its far end.
   *
   * Not a pipe the run also meets at its other end (the pair would close on
   * itself into a ring), and nothing still a ghost on either side.
   */
  private fusionPartner(laid: PipeComponent): {
    joint: Connection; own: Port; other: PipeComponent; otherPort: Port;
  } | null {
    if (buildGhost(laid)) return null;
    const ends = [...laid.ports].sort((p, q) => p.position.x - q.position.x);
    const partnerOf = (port: Port): { conn: Connection; comp: PlantComponent; port: Port } | null => {
      for (const conn of this.plantState.connections) {
        const mine = conn.fromComponentId === laid.id && conn.fromPortId === port.id ? 'from'
          : conn.toComponentId === laid.id && conn.toPortId === port.id ? 'to' : null;
        if (!mine) continue;
        const compId = mine === 'from' ? conn.toComponentId : conn.fromComponentId;
        const portId = mine === 'from' ? conn.toPortId : conn.fromPortId;
        const comp = this.plantState.components.get(compId);
        const theirs = comp?.ports.find(p => p.id === portId);
        if (comp && theirs) return { conn, comp, port: theirs };
      }
      return null;
    };
    const partners = ends.map(partnerOf);
    for (let i = 0; i < ends.length; i++) {
      const p = partners[i];
      if (!p || p.comp.type !== 'pipe' || p.comp.id === laid.id) continue;
      if ((p.conn.length ?? 0) !== 0 || buildGhost(p.conn) || buildGhost(p.comp)) continue;
      const other = p.comp as PipeComponent;
      if (!this.sameLine(laid, other)) continue;
      // Never fuse back what the pipe rule laid as a chain: a pair whose
      // combined run would climb more than one link may stays two pipes
      if (pipeSegmentCount(this.farEndHeight(other, p.port) - this.farEndHeight(laid, ends[i])) > 1) continue;
      if (partners.some((q, j) => j !== i && q?.comp.id === other.id)) continue;
      return { joint: p.conn, own: ends[i], other, otherPort: p.port };
    }
    return null;
  }

  /**
   * Make a newly built run of pipe part of the pipe it was laid onto: one
   * pipe, one volume, instead of two pipes and a joint. The older pipe
   * survives (its id, its label, its live contents) and grows by the run's
   * length along the run's route; whatever the run's far end was joined to
   * is joined to the older pipe's end instead.
   *
   * Call once the run is really built - with builds timed, when the job
   * finishes, never while it is a ghost. The run's metres were charged when
   * it was laid and are now in the older pipe, so removing the run refunds
   * nothing (deleting the fused pipe later hands back the whole length).
   * Its fluid is not merged: the run was started at its partner's
   * conditions (layGroundPipe), and the fused pipe carries on from the
   * older pipe's state over its new length.
   *
   * Returns the surviving pipe's id, or null when the run fuses with nothing.
   */
  fuseLaidPipe(pipeId: string): string | null {
    const laid = this.plantState.components.get(pipeId);
    if (!laid || laid.type !== 'pipe') return null;
    const run = laid as PipeComponent;
    const match = this.fusionPartner(run);
    if (!match) return null;
    const { joint, own, other, otherPort } = match;

    const runAtEnd = own.position.x > run.length / 2;
    const otherAtEnd = otherPort.position.x > other.length / 2;
    const runRoute = pipeRoute(run);
    // The run's route walked from the joint out to its far end
    const outward = runAtEnd ? [...runRoute].reverse() : runRoute;
    const farElevation = runAtEnd ? (run.elevation ?? 0) : (run.endElevation ?? run.elevation ?? 0);
    const farPort = run.ports.find(p => p !== own)!;
    const otherRoute = pipeRoute(other);
    const otherEndPort = other.ports.find(p => p.position.x > other.length / 2);

    this.deleteConnectionObject(joint);   // zero length: refunds nothing

    const route = otherAtEnd
      ? simplifyRoute([...otherRoute, ...outward.slice(1)])
      : simplifyRoute([...[...outward].reverse(), ...otherRoute.slice(1)]);
    other.route = route;
    other.length += run.length;
    if (otherAtEnd) {
      other.endPosition = { x: route[route.length - 1].x, y: route[route.length - 1].y };
      other.endElevation = farElevation;
    } else {
      other.position = { x: route[0].x, y: route[0].y };
      other.elevation = farElevation;
    }
    if (otherEndPort) otherEndPort.position = { x: other.length, y: 0 };

    // Whatever the run's far end was joined to now meets the older pipe
    for (const conn of this.plantState.connections) {
      let partnerId: string | null = null, partnerPortId: string | null = null;
      if (conn.fromComponentId === run.id && conn.fromPortId === farPort.id) {
        conn.fromComponentId = other.id;
        conn.fromPortId = otherPort.id;
        partnerId = conn.toComponentId; partnerPortId = conn.toPortId;
      } else if (conn.toComponentId === run.id && conn.toPortId === farPort.id) {
        conn.toComponentId = other.id;
        conn.toPortId = otherPort.id;
        partnerId = conn.fromComponentId; partnerPortId = conn.fromPortId;
      } else {
        continue;
      }
      otherPort.connectedTo = partnerPortId!;
      const partnerPort = this.plantState.components.get(partnerId!)?.ports.find(p => p.id === partnerPortId);
      if (partnerPort) partnerPort.connectedTo = otherPort.id;
    }

    this.plantState.components.delete(run.id);
    console.log(`[Construction] Pipe '${run.id}' (${run.length.toFixed(1)} m) fused into '${other.id}', ` +
      `now ${other.length.toFixed(1)} m`);
    return other.id;
  }

  /** Every component id that goes away when this one is deleted (sub-components included). */
  private idsRemovedWith(componentId: string): Set<string> {
    const ids = new Set<string>([componentId]);
    const component = this.plantState.components.get(componentId);
    if (component && component.type === 'reactorVessel') {
      const rv = component as ReactorVesselComponent;
      if (rv.coreBarrelId) ids.add(rv.coreBarrelId);
      if ((rv as any).insideBarrelId) ids.add((rv as any).insideBarrelId);
      if ((rv as any).outsideBarrelId) ids.add((rv as any).outsideBarrelId);
    }
    return ids;
  }

  /**
   * The connections attached to a component that is about to be deleted, in
   * the three kinds that matter when deciding what happens to them:
   *
   *  - `keepable`  a run that CARRIES pipe and has something at its other end
   *                to stay attached to. It can be left standing as ground
   *                pipe along the very route it is drawn along.
   *  - `doomed`    a run that carries pipe but has nothing to hold it up: its
   *                far end goes with the same deletion, it runs to open air,
   *                or it is an opening into the vessel this component sits
   *                inside. It goes either way, and its metres come back.
   *  - `joints`    a connection with NO length: two things touching, not a
   *                run. There is no pipe in it to leave on the ground, and
   *                whatever it touches (a section of ground pipe, usually)
   *                keeps standing exactly where it is - only the joint goes.
   */
  attachedPipeRuns(componentId: string): {
    keepable: Connection[]; doomed: Connection[]; joints: Connection[];
  } {
    const ids = this.idsRemovedWith(componentId);
    const keepable: Connection[] = [];
    const doomed: Connection[] = [];
    const joints: Connection[] = [];
    for (const conn of this.plantState.connections) {
      const touchesFrom = ids.has(conn.fromComponentId);
      const touchesTo = ids.has(conn.toComponentId);
      if (!touchesFrom && !touchesTo) continue;
      const otherId = touchesFrom ? conn.toComponentId : conn.fromComponentId;
      const other = this.plantState.components.get(otherId);
      const doomedComponent = this.plantState.components.get(touchesFrom ? conn.fromComponentId : conn.toComponentId);
      const nested = !!other && !!doomedComponent &&
        (other.containedBy === doomedComponent.id || doomedComponent.containedBy === other.id);
      if (!((conn.length ?? 0) > 0) && !(touchesFrom && touchesTo)) joints.push(conn);
      else if (touchesFrom && touchesTo) doomed.push(conn);
      else if (!other || nested) doomed.push(conn);
      else if (!connectionRoute(conn, this.plantState)) doomed.push(conn);
      else keepable.push(conn);
    }
    return { keepable, doomed, joints };
  }

  /**
   * Leave a component's pipe runs standing when it is deleted: each keepable
   * connection becomes a pipe COMPONENT along the very route it was drawn
   * along, still attached at its far end and with a free end where the
   * component used to be.
   *
   * The stock ledger nets to zero by construction: deleting the connection
   * refunds its length and the pipe is charged exactly that same length.
   * Returns how many runs were left standing.
   */
  detachConnectionsAsPipes(componentId: string): number {
    const { keepable } = this.attachedPipeRuns(componentId);
    const ids = this.idsRemovedWith(componentId);
    let kept = 0;

    for (const conn of keepable) {
      const route = connectionRoute(conn, this.plantState);
      if (!route || route.length < 2) continue;
      const survivingIsFrom = !ids.has(conn.fromComponentId);
      const survivorId = survivingIsFrom ? conn.fromComponentId : conn.toComponentId;
      const survivorPortId = survivingIsFrom ? conn.fromPortId : conn.toPortId;
      const survivor = this.plantState.components.get(survivorId);
      if (!survivor) continue;
      const survivorElevation = (survivingIsFrom ? conn.fromElevation : conn.toElevation)
        ?? this.getPortRelativeElevation(
          survivor, survivor.ports.find(p => p.id === survivorPortId)!);

      const length = conn.length ?? routeLength(route);
      const flowArea = connectionFlowArea(conn,
        this.plantState.components.get(conn.fromComponentId), this.plantState.components.get(conn.toComponentId));
      const diameter = Math.sqrt(flowArea * 4 / Math.PI);
      const fluid = survivor.fluid;

      // The pipe is drawn along the run as it stands; its INLET end is
      // route[0], so a run whose surviving end is `to` keeps its direction
      // and joins the survivor at its right-hand port.
      const label = `${(this.plantState.components.get(componentId)?.label) || componentId} line`;
      const pipeId = this.createComponent({
        type: 'pipe',
        name: label,
        position: { x: route[0].x, y: route[0].y },
        properties: {
          name: label,
          length,
          route: route.map(p => ({ x: p.x, y: p.y })),
          diameter,
          pressureRating: this.effectivePressureRating(survivor as any, survivorPortId) || 155,
          elevation: (survivor.elevation ?? 0) + survivorElevation,
          initialPhase: fluid?.phase ?? 'liquid',
          initialPressure: fluid ? fluid.pressure / 1e5 : 1,
          initialTemperature: fluid ? fluid.temperature - 273.15 : 25,
          initialQuality: fluid?.quality ?? 0,
        },
      });

      // Whatever happens next, the old connection goes: its component is
      // about to disappear. Deleting it first frees the survivor's port and
      // hands its metres back, which is exactly what the new pipe just cost.
      this.deleteConnectionObject(conn);
      if (!pipeId) {
        console.warn(`[Construction] Could not leave the run ${conn.fromComponentId} -> ` +
          `${conn.toComponentId} standing; it was removed with its component.`);
        continue;
      }

      const pipe = this.plantState.components.get(pipeId) as PipeComponent;
      const pipePortId = survivingIsFrom ? `${pipeId}-left` : `${pipeId}-right`;
      if (this.createConnection(pipePortId, survivorPortId, pipe.diameter / 2,
          survivorElevation, flowArea)) {
        kept++;
      } else {
        console.warn(`[Construction] Ground pipe '${pipeId}' could not be reattached to ` +
          `'${survivorPortId}'; it stands with two free ends.`);
        kept++;
      }
    }
    if (kept > 0) console.log(`[Construction] Left ${kept} pipe run(s) standing as ground pipe`);
    return kept;
  }

  /**
   * Delete a component and all its connections
   */
  deleteComponent(componentId: string): boolean {
    return this.removeComponent(componentId, true);
  }

  /**
   * Remove a component that has been DESTROYED (a wave took it): the same
   * removal as deleteComponent, but nothing goes back on the warehouse shelf.
   * A separate method rather than an option because callers wrap and
   * re-export deleteComponent by its one-argument shape (Jack's journal).
   */
  destroyComponent(componentId: string): boolean {
    return this.removeComponent(componentId, false);
  }

  private removeComponent(componentId: string, salvage: boolean): boolean {
    const component = this.plantState.components.get(componentId);
    if (!component) {
      console.error(`[Construction] Cannot delete: component ${componentId} not found`);
      return false;
    }

    // Everything that goes with it (a reactor vessel's core barrel, ...)
    const idsToDelete = this.idsRemovedWith(componentId);

    // Remove all connections involving any of these components
    const connectionsToRemove = this.plantState.connections.filter(
      conn => idsToDelete.has(conn.fromComponentId) || idsToDelete.has(conn.toComponentId)
    );

    for (const conn of connectionsToRemove) {
      // Clear connectedTo references on the ports
      const fromComp = this.plantState.components.get(conn.fromComponentId);
      const toComp = this.plantState.components.get(conn.toComponentId);

      if (fromComp) {
        const fromPort = fromComp.ports.find(p => p.id === conn.fromPortId);
        if (fromPort) fromPort.connectedTo = undefined;
      }
      if (toComp) {
        const toPort = toComp.ports.find(p => p.id === conn.toPortId);
        if (toPort) toPort.connectedTo = undefined;
      }
    }

    // Back on the shelf: this component, plus every run that went with it.
    // Sub-components that came free with the parent (a reactor vessel's core
    // barrel) are not refunded - they were never charged. A destroyed
    // component (salvage = false) refunds nothing: it is at the bottom of
    // the sea.
    if (salvage) refundDeletedComponent(this.plantState, component, connectionsToRemove);

    // Filter out the removed connections
    this.plantState.connections = this.plantState.connections.filter(
      conn => !idsToDelete.has(conn.fromComponentId) && !idsToDelete.has(conn.toComponentId)
    );

    // Remove all components
    for (const id of idsToDelete) {
      this.plantState.components.delete(id);
    }
    // Anything that was fed from them is now unwired (their wires go too)
    clearPowerReferences(this.plantState, idsToDelete);

    console.log(`[Construction] Deleted ${idsToDelete.size} component(s) and ${connectionsToRemove.length} connection(s)`);
    return true;
  }

  /**
   * Change how many tube bundles a heat exchanger's shell holds.
   *
   * Rebuilds the tube-side nozzles: each bundle needs its own pair, and the
   * existing ones move as the bundles resize into narrower slots. The first
   * bundle keeps its port IDs, so connections already drawn into it survive
   * untouched; connections into bundles that no longer exist are dropped,
   * because a connection to a missing port cannot be built into a flow path.
   */
  private setHeatExchangerBundleCount(hx: HeatExchangerComponent, bundleCount: number): void {
    const isVertical = hxIsVertical(hx as unknown as Record<string, any>);
    const shellDiameter = isVertical ? hx.width : hx.height;
    const shellLength = isVertical ? hx.height : hx.width;
    const oldConnections = new Map(hx.ports.map(p => [p.id, p.connectedTo]));

    hx.bundleCount = bundleCount > 1 ? bundleCount : undefined;
    hx.ports = heatExchangerPorts({
      id: hx.id, isVertical, hxType: hx.hxType || 'utube',
      shellDiameter, shellLength,
      plenumLength: hx.plenumLength ?? 0.8,
      bundleCount,
    });
    // Carry each surviving port's connection over to its rebuilt twin
    for (const port of hx.ports) {
      const previous = oldConnections.get(port.id);
      if (previous) port.connectedTo = previous;
    }

    const live = new Set(hx.ports.map(p => p.id));
    const orphaned = this.plantState.connections.filter(conn =>
      (conn.fromComponentId === hx.id && !live.has(conn.fromPortId)) ||
      (conn.toComponentId === hx.id && !live.has(conn.toPortId))
    );
    for (const conn of orphaned) {
      const otherId = conn.fromComponentId === hx.id ? conn.toComponentId : conn.fromComponentId;
      const otherPortId = conn.fromComponentId === hx.id ? conn.toPortId : conn.fromPortId;
      const otherPort = this.plantState.components.get(otherId)?.ports.find(p => p.id === otherPortId);
      if (otherPort) otherPort.connectedTo = undefined;
    }
    if (orphaned.length > 0) {
      this.plantState.connections = this.plantState.connections.filter(c => !orphaned.includes(c));
      console.warn(`[Construction] ${hx.id}: now ${bundleCount} tube bundle(s) - removed ` +
        `${orphaned.length} connection(s) to bundles that no longer exist`);
    }
    console.log(`[Construction] ${hx.id}: ${bundleCount} tube bundle(s), ` +
      `${hx.ports.length} ports`);
  }

  /**
   * Delete a specific connection
   */
  deleteConnection(fromComponentId: string, toComponentId: string): boolean {
    // Find the connection
    const connIndex = this.plantState.connections.findIndex(
      conn => (conn.fromComponentId === fromComponentId && conn.toComponentId === toComponentId) ||
              (conn.fromComponentId === toComponentId && conn.toComponentId === fromComponentId)
    );

    if (connIndex === -1) {
      console.error(`[Construction] Cannot delete: connection between ${fromComponentId} and ${toComponentId} not found`);
      return false;
    }

    return this.removeConnectionAt(connIndex);
  }

  /**
   * Delete THIS connection, not "one between these two components". Two runs
   * can join the same pair of components (a supply and a return), so a
   * selection on the grid names the connection object itself.
   */
  deleteConnectionObject(connection: Connection): boolean {
    const index = this.plantState.connections.indexOf(connection);
    if (index === -1) {
      console.error(`[Construction] Cannot delete: that connection is not in the plant`);
      return false;
    }
    return this.removeConnectionAt(index);
  }

  /** Free both ports, refund the run's metres, and take it out of the plant. */
  private removeConnectionAt(connIndex: number): boolean {
    const conn = this.plantState.connections[connIndex];

    // Clear connectedTo references on the ports
    const fromComp = this.plantState.components.get(conn.fromComponentId);
    const toComp = this.plantState.components.get(conn.toComponentId);

    if (fromComp) {
      const fromPort = fromComp.ports.find(p => p.id === conn.fromPortId);
      if (fromPort) fromPort.connectedTo = undefined;
    }
    if (toComp) {
      const toPort = toComp.ports.find(p => p.id === conn.toPortId);
      if (toPort) toPort.connectedTo = undefined;
    }

    // Its length goes back on the pipe racks
    refund(this.plantState, chargeForPipe(conn.length ?? 0));

    // Remove the connection
    this.plantState.connections.splice(connIndex, 1);

    console.log(`[Construction] Deleted connection: ${conn.fromComponentId} → ${conn.toComponentId}`);
    return true;
  }

  /**
   * Update component properties from edited values
   */
  /**
   * Rebuild a turbine-generator's connectable extraction Port objects from
   * its extractionPorts array (single source of truth). Slot ids
   * (extraction-1..N) are stable across edits, so an existing connection
   * survives as long as its slot keeps a nonzero pressure; positions are
   * respread evenly along the bottom of the casing (the array is
   * pressure-sorted, so the highest-pressure bleed sits closest to the
   * inlet). Used at creation and by updateComponent, which is what lets an
   * extraction added AFTER the turbine was built become a real,
   * connectable port.
   */
  private syncTurbineExtractionPortObjects(turbine: Record<string, any>): void {
    const ports = turbine.ports as Port[];
    const extractions = (turbine.extractionPorts ?? []) as ExtractionPort[];
    const isExtractionPort = (p: Port) => p.id.includes('-extraction-');

    const oldPorts = new Map(ports.filter(isExtractionPort).map(p => [p.id, p]));
    turbine.ports = ports.filter(p => !isExtractionPort(p));

    // Casing length is stored as width, exhaust diameter as height
    const length = turbine.width;
    const n = extractions.length;
    extractions.forEach((ext, i) => {
      // Spread evenly between 25% and 75% of the casing, inlet side first
      const xFraction = n === 1 ? 0.5 : 0.25 + (0.5 * i) / (n - 1);
      const xPos = turbine.orientation === 'right-left'
        ? length / 2 - length * xFraction
        : -length / 2 + length * xFraction;
      const portId = `${turbine.id}-${ext.id}`;
      const old = oldPorts.get(portId);
      turbine.ports.push({
        id: portId,
        position: { x: xPos, y: turbine.height / 2 },  // Bottom of turbine
        direction: 'out',
        ...(old?.connectedTo ? { connectedTo: old.connectedTo } : {}),
      });
    });
  }

  /** The liquid picked in a dialog, applied to the circuit. Returns why not. */
  private refill(component: PlantComponent, properties: Record<string, any>): string | null {
    const picks: ['coolant' | 'tubeCoolant' | 'shellCoolant', 'tube' | 'shell' | undefined][] =
      component.type === 'heatExchanger' ? [['tubeCoolant', 'tube'], ['shellCoolant', 'shell']] : [['coolant', undefined]];
    for (const [field, side] of picks) {
      const wanted = properties[field];
      if (wanted === undefined || wanted === (portCoolant(component, side ?? '') ?? 'water')) continue;
      // What is typed beside it is what the circuit is filled at
      const fluid = portFluid(component, side ?? '');
      if (fluid && !side && !properties.matchUpstream) {
        if (properties.initialTemperature !== undefined) fluid.temperature = properties.initialTemperature + 273.15;
        if (properties.initialPressure !== undefined) fluid.pressure = properties.initialPressure * 1e5;
      }
      const no = refillCircuit(this.plantState, component, side, wanted);
      if (no) return no;
    }
    return null;
  }

  updateComponent(componentId: string, properties: Record<string, any>): boolean {
    const component = this.plantState.components.get(componentId) as Record<string, any>;
    if (!component) {
      console.error(`[Construction] Cannot update: component ${componentId} not found`);
      return false;
    }
    if (component.type === 'vessel' && component.coreDiameter !== undefined && properties.diameter !== undefined) {
      // A core standing in a tank. The dialog's height and diameter are the
      // core's, not the tank's, so this is the core being laid out again.
      const relaid = this.addCoreToContainer(componentId, properties);
      if (!relaid.success) this.lastRefusal = relaid.error!;
      else {
        if (properties.name !== undefined) component.label = properties.name;
        if (properties.nqa1 !== undefined) component.nqa1 = properties.nqa1;
      }
      return relaid.success;
    }
    // The liquid, first: changing it restarts the whole circuit at conditions
    // it exists in, and the temperature and pressure below are then set on top
    if (component.type === 'tank' && (properties.coolant ?? 'water') !== 'water') delete component.twoRegions;
    const refilled = this.refill(component as PlantComponent, properties);
    if (refilled) {
      this.lastRefusal = refilled;
      return false;
    }
    const ratingBefore = turbineRatingInputs(component);
    const vesselBefore = component.type === 'reactorVessel'
      ? this.reactorConditions(component as ReactorVesselComponent) : undefined;

    // NQA-1 property (applies to all components). First, because it picks
    // the design code every wall below is re-sized by.
    if (properties.nqa1 !== undefined) {
      component.nqa1 = properties.nqa1;
    }
    // ...and the material, which sets the allowable stress those walls are
    // sized at
    if (properties.material !== undefined) {
      component.material = properties.material;
    }

    // Apply property updates with unit conversions
    if (properties.name !== undefined) {
      component.label = properties.name;
    }
    if (properties.insulationThickness > 0) component.insulationThickness = properties.insulationThickness / 1000;
    else if (properties.insulationThickness !== undefined) delete component.insulationThickness;
    // Electrical wiring (any component). Blank = unwired: the field goes.
    if (properties.powerSupply !== undefined) {
      if (properties.powerSupply) component.powerSupplyId = properties.powerSupply;
      else delete component.powerSupplyId;
    }
    if (properties.backupPowerSupply !== undefined) {
      if (properties.backupPowerSupply) component.backupPowerSupplyId = properties.backupPowerSupply;
      else delete component.backupPowerSupplyId;
    }
    // Electrical equipment: stored under the dialog's own names, except the
    // two percentages, which the model keeps as fractions
    if (ELECTRICAL_PART_TYPES.has(component.type)) {
      for (const key of ['voltage', 'ratingMVA', 'primaryVoltage', 'secondaryVoltage', 'ratingKW',
                         'startTime', 'fuelHours', 'capacityKWh', 'dischargeKW', 'chargerKW']) {
        if (properties[key] !== undefined) component[key] = properties[key];
      }
      for (const key of ['dc', 'closed', 'autoStart', 'running']) {
        if (properties[key] !== undefined) component[key] = !!properties[key];
      }
      if (properties.fuelLevel !== undefined) component.fuelFraction = properties.fuelLevel / 100;
      if (properties.initialCharge !== undefined) component.chargeFraction = properties.initialCharge / 100;
    }
    if (properties.elevation !== undefined) {
      component.elevation = properties.elevation;
    }
    if (properties.height !== undefined) {
      component.height = properties.height;
    }
    if (properties.diameter !== undefined && component.type !== 'tank') {
      component.diameter = properties.diameter;
      // A valve's pinned connection elevations derive from its visual
      // height (2x diameter), so they must follow a diameter change
      if (component.type === 'valve') {
        this.refreshPinnedConnectionElevations(component as PlantComponent);
      }
    }
    if (component.type === 'valve' && properties.seatDiameter !== undefined) {
      // 0 in the dialog is a valve as wide as its pipe, stored as no seat at all
      if (properties.seatDiameter > 0) component.seatDiameter = properties.seatDiameter;
      else delete component.seatDiameter;
    }
    if (component.type === 'recombiner') {
      const next = { size: properties.size ?? component.size, units: Math.round(properties.units ?? component.units) };
      component.width = recombinerBank(next).width;
      Object.assign(component, next);
    }
    if (component.type === 'iceCondenser') {
      const now = component as unknown as IceCondenserComponent;
      const next = { ...now, ...iceCondenserFields({ ...iceCondenserProps(now), ...properties }) };
      iceCondenserSizes(next);
      const loaded = next.iceMass !== now.iceMass || next.iceTemperature !== now.iceTemperature;
      Object.assign(component, loaded ? next : { ...next, fluid: now.fluid, initialNcg: now.initialNcg });
      if (loaded) delete component.iceLeft;      // a new load is a full one
      for (const p of iceCondenserPorts(next)) component.ports.find((o: Port) => o.id === p.id).position = p.position;
      this.refreshPinnedConnectionElevations(component as PlantComponent);
    }
    if (component.type === 'jetPump') {
      const next = { ...component } as JetPumpComponent & Record<string, any>;
      for (const key of ['nozzleDiameter', 'throatDiameter', 'outletDiameter', 'nozzleLoss', 'suctionLoss', 'diffuserLoss', 'ringDiameter', 'ringAngle']) {
        if (properties[key] !== undefined) next[key] = properties[key];
      }
      if (properties.units !== undefined) next.units = Math.round(properties.units);
      jetPumpAreas(next);                       // (these throw, saying what does not fit)
      next.width = jetPumpBankWidth(next);
      Object.assign(component, next);
      for (const p of jetPumpPorts(component.id, next)) component.ports.find((o: Port) => o.id === p.id).position = p.position;
      this.refreshPinnedConnectionElevations(component as PlantComponent);
    }
    if (component.type === 'separator') {
      for (const key of ['barrelDiameter', 'vaneAngle', 'lossCoefficient', 'skimmerFraction']) {
        if (properties[key] !== undefined) component[key] = properties[key];
      }
      if (properties.units !== undefined) component.units = Math.round(properties.units);
      component.width = separatorBankWidth(component.units, component.barrelDiameter);
      for (const p of separatorPorts(component.id, component.width, component.height)) {
        component.ports.find((o: Port) => o.id === p.id).position = p.position;
      }
      this.refreshPinnedConnectionElevations(component as PlantComponent);
    }
    if (properties.length !== undefined) {
      component.length = properties.length;
    }
    // Generic pressure rating (pipes, tanks, pressurizers, ...). Heat exchangers
    // and reactor vessels have their own rating fields handled below and must
    // NOT be overwritten by this generic path.
    if (properties.pressureRating !== undefined &&
        component.type !== 'heatExchanger' && component.type !== 'reactorVessel') {
      component.pressureRating = properties.pressureRating;
    }
    // Tank/pressurizer geometry: the drawn width (= diameter) and height are
    // the single source of truth; the simulation derives the cylinder volume
    // from them. Volume is authoritative when submitted (the dialog keeps the
    // diameter field consistent with it); a stray stored 'volume' from a
    // loaded preset would silently override the drawn geometry in the
    // simulation, so it is removed once the user edits the geometry here.
    if (component.type === 'tank' && component.fuelRodCount === undefined) {
      if (properties.volume !== undefined && component.height) {
        component.width = 2 * Math.sqrt(properties.volume / (Math.PI * component.height));
        delete component.volume;
      } else if (properties.diameter !== undefined) {
        component.width = properties.diameter;
        delete component.volume;
      }
    }
    // A tank drawn as a terrain water body (see TankComponent.waterBody).
    // Blank means "an ordinary tank", so the field is removed rather than
    // stored empty - a stray '' would still count as "has a water body".
    if (component.type === 'tank' && properties.waterBody !== undefined) {
      const body = String(properties.waterBody).trim();
      if (body) component.waterBody = body;
      else delete component.waterBody;
    }
    // Radiant cavity surface. One nested block written whole: it is only
    // meaningful complete, and a half-built one would wire a radiation path
    // with a made-up view factor. Unchecking removes it, which removes the
    // heat path - the same edit, read the other way.
    if (properties.radiantSurface !== undefined) {
      if (properties.radiantSurface) {
        const prev = component.radiantSurface ?? {};
        component.radiantSurface = {
          facesComponentId: properties.radiantFaces ?? prev.facesComponentId ?? '',
          diameter: properties.radiantDiameter ?? prev.diameter ?? 6,
          height: properties.radiantHeight ?? prev.height ?? 10,
          emissivity: properties.radiantEmissivity ?? prev.emissivity ?? 0.9,
          facingEmissivity: properties.radiantFacingEmissivity ?? prev.facingEmissivity ?? 0.8,
          // mm in the dialog, m in the model
          thickness: (properties.radiantThickness ?? (prev.thickness ?? 0.006) * 1000) / 1000,
          hydraulicDiameter:
            (properties.radiantBore ?? (prev.hydraulicDiameter ?? 0.06) * 1000) / 1000,
        };
      } else {
        delete component.radiantSurface;
      }
    }
    // Condenser geometry: square footprint, V = width² × height
    if (component.type === 'condenser' && properties.volume !== undefined && component.height) {
      component.width = Math.sqrt(properties.volume / component.height);
      delete component.volume;
    }
    // Spent-fuel racks: dialog edits MW, the thermal node reads W. The pool
    // has no pressure field of its own - it is open to the air, so its steam
    // pressure follows the water temperature.
    if (component.type === 'pool') {
      for (const field of ['side', 'depth', 'wallThickness', 'coverThickness', 'assemblyCount',
                           'rodsPerAssembly', 'rackHeight', 'rackBottomElevation',
                           'fuelAgeDays'] as const) {
        if (properties[field] !== undefined) component[field] = properties[field];
      }
      if (properties.fuelPower !== undefined) component.fuelPower = properties.fuelPower * 1e6;
      if (properties.initialTemperature !== undefined && component.fluid) {
        component.fluid.pressure = Math.max(
          saturationPressure(properties.initialTemperature + 273.15), MIN_STEAM_PRESSURE_PA);
      }
    }
    // Building footprint: the shape picks which dimensions the footprint - and
    // so the simulated volume, the wall ports and what stands inside - comes
    // from. Nothing wrote it here, so an edit to 'rectangle' stored the new
    // width and length and stayed a cylinder.
    if (component.type === 'building') {
      if (properties.buildingShape !== undefined) {
        if (properties.buildingShape !== 'cylinder' && properties.buildingShape !== 'rectangle') {
          throw new Error(
            `[Construction] Building '${componentId}': shape '${properties.buildingShape}' ` +
            `is neither 'cylinder' nor 'rectangle'`);
        }
        component.shape = properties.buildingShape;
      }
      // diameter, length and height arrive through the generic writes above
      if (properties.width !== undefined) component.width = properties.width;
      if (properties.steelFraction !== undefined) component.steelFraction = properties.steelFraction;
      if (properties.steelForm !== undefined) component.steelForm = properties.steelForm;
      if (properties.ringSpacing !== undefined) component.ringSpacing = properties.ringSpacing;
      if (properties.sealing !== undefined) component.sealing = sealingOf(properties);
      if (properties.ventArea !== undefined) component.ventArea = properties.ventArea;
      if (properties.ventPressure !== undefined) component.ventPressure = properties.ventPressure;
      if (properties.fanFlow !== undefined) component.fanFlow = properties.fanFlow;
      if (properties.fanFiltered !== undefined) component.fanFiltered = properties.fanFiltered;
      if (properties.stackHeight !== undefined) component.stackHeight = properties.stackHeight;
      // The rating follows the wall, not the other way round: the thickness
      // is what the dialog edits, so it is the stored authority and this
      // keeps pressureRating (which the factory sizes burst from) in step
      if (properties.wallThickness !== undefined) component.wallThickness = properties.wallThickness;
      if (properties.basematThickness !== undefined) component.basematThickness = properties.basematThickness;
      component.pressureRating =
        buildingRatingForWall(buildingSpecOf(component), component.wallThickness);
      // Compartments. Blanking the list is a real edit - it merges the rooms
      // back into one volume - so an empty string clears them rather than
      // being read as "unchanged".
      if (properties.floors !== undefined || properties.floorThickness !== undefined) {
        const floors = parseElevationList(
          properties.floors !== undefined
            ? properties.floors as string
            : (component.floors ?? []).join(', '));
        const thickness = floorThicknessFor(
          properties.floorThickness !== undefined
            ? properties.floorThickness as string
            : (component.floorThickness ?? []).join(', '),
          floors.length);
        if (floors.length === 0) {
          delete component.floors;
          delete component.floorThickness;
        } else {
          // Throws on a floor outside the building or overlapping slabs
          buildingRooms({
            elevation: component.elevation ?? 0, height: component.height,
            floors, floorThickness: thickness, label: componentId,
          });
          component.floors = floors;
          if (thickness.length > 0) component.floorThickness = thickness;
          else delete component.floorThickness;
        }
      }
      if (properties.buildingShape !== undefined || properties.diameter !== undefined ||
          properties.width !== undefined || properties.length !== undefined ||
          properties.height !== undefined) {
        this.applyBuildingGeometry(componentId, component);
      }
    }
    if (properties.traceHeating !== undefined) {
      if (properties.traceHeating > 0) component.traceHeating = properties.traceHeating; else delete component.traceHeating;
    }
    // Pressurizer heaters: dialog edits MW, simulation reads heaterCapacity in W
    if (properties.heaterPower !== undefined) {
      component.heaterCapacity = properties.heaterPower * 1e6;
    }
    if (properties.twoRegions !== undefined) {
      if (properties.twoRegions && !component.fluid?.coolant) component.twoRegions = true;
      else delete component.twoRegions;
    }
    if (properties.sprayFlow !== undefined) {
      component.sprayFlow = properties.sprayFlow;
    }
    if (properties.roughness !== undefined) {
      component.roughness = properties.roughness;
    }
    // matchUpstream (valves, pumps): factory overrides initial P/T from the
    // upstream node when set
    if (properties.matchUpstream !== undefined) {
      component.matchUpstream = properties.matchUpstream;
    }

    // Pipe-specific endpoint properties
    if (component.type === 'pipe') {
      const pipe = component as PipeComponent;

      // Update start position
      if (properties.startX !== undefined) {
        pipe.position.x = properties.startX;
      }
      if (properties.startY !== undefined) {
        pipe.position.y = properties.startY;
      }

      // Update end position
      if (properties.endX !== undefined || properties.endY !== undefined) {
        if (!pipe.endPosition) {
          pipe.endPosition = { x: pipe.position.x + pipe.length, y: pipe.position.y };
        }
        if (properties.endX !== undefined) {
          pipe.endPosition.x = properties.endX;
        }
        if (properties.endY !== undefined) {
          pipe.endPosition.y = properties.endY;
        }
      }

      // Update end elevation
      if (properties.endElevation !== undefined) {
        pipe.endElevation = properties.endElevation;
      }

      // Recalculate length from endpoints (3D distance)
      if (pipe.endPosition && pipe.endElevation !== undefined && pipe.elevation !== undefined) {
        const dx = pipe.endPosition.x - pipe.position.x;
        const dy = pipe.endPosition.y - pipe.position.y;
        const dz = pipe.endElevation - pipe.elevation;
        pipe.length = Math.sqrt(dx*dx + dy*dy + dz*dz);

        // Update port positions to match new length
        const rightPort = pipe.ports.find(p => p.id.endsWith('-right'));
        if (rightPort) {
          rightPort.position.x = pipe.length;
        }
      }

      // The wall follows the bore, rating, code and material as at creation
      if (properties.diameter !== undefined || properties.pressureRating !== undefined ||
          properties.nqa1 !== undefined || properties.material !== undefined) {
        pipe.thickness = designWallThickness({
          pressureBar: pipe.pressureRating ?? 155, diameter: pipe.diameter, measuredOn: 'inner',
          form: 'seamless', nqa1: component.nqa1 ?? false, material: component.material,
          label: pipe.label || pipe.id,
        });
      }
    }

    // Valve-specific properties. Check valves keep valveType === 'check'
    // (that's what selects their behavior and dialog) - their swing/lift/
    // tilting-disc flavor is stored separately. Relief valves and PORVs have
    // no type selector at all; writing the generic 'type' into valveType for
    // them would silently turn them into ordinary valves.
    if (properties.type !== undefined && component.type === 'valve') {
      if (component.valveType === 'check') {
        component.checkValveType = properties.type;
      } else if (component.valveType !== 'relief' && component.valveType !== 'porv') {
        component.valveType = properties.type;
      }
    }
    if (properties.initialPosition !== undefined && component.type === 'valve') {
      if (component.valveType === 'porv') {
        // PORV initial state is a select: 'auto' | 'open' | 'closed'
        component.controlMode = properties.initialPosition;
        component.opening = properties.initialPosition === 'open' ? 1 : 0;
      } else {
        component.opening = properties.initialPosition / 100; // % to 0-1
      }
    }
    if (properties.hasBlockValve !== undefined && component.type === 'valve') {
      component.hasBlockValve = properties.hasBlockValve;
    }

    // Relief valve / PORV specific
    if (properties.setpoint !== undefined) {
      component.setpoint = properties.setpoint * 1e5; // bar to Pa
    }
    if (properties.blowdown !== undefined) {
      component.blowdown = properties.blowdown / 100; // % to 0-1
    }

    // Check valve specific
    if (properties.crackingPressure !== undefined) {
      component.crackingPressure = properties.crackingPressure * 1e5; // bar to Pa
    }

    // Pump-specific properties
    if (properties.ratedFlow !== undefined) {
      component.ratedFlow = properties.ratedFlow;
      // Recalculate diameter based on new flow
      if (component.type === 'pump') {
        const flow = properties.ratedFlow;
        component.diameter = pumpBoreForFlow(flow);
        // Recalculate port positions
        this.updatePumpPorts(component as PlantComponent);
      }
    }
    if (properties.ratedHead !== undefined) {
      component.ratedHead = properties.ratedHead;
    }
    if (properties.initialState !== undefined && component.type === 'pump') {
      component.running = properties.initialState === 'on';
    }
    if (component.type === 'pump') {
      if (properties.type !== undefined) {
        // Water to gas or back: the casing starts full of what it now pumps
        if ((properties.type === 'compressor') !== (component.pumpType === 'compressor')) {
          component.fluid.phase = properties.type === 'compressor' ? 'vapor' : 'liquid';
          component.fluid.quality = properties.type === 'compressor' ? 1 : 0;
        }
        component.pumpType = properties.type;
      }
      if (properties.shaftTurbineId !== undefined) {
        if (properties.shaftTurbineId) component.shaftTurbineId = properties.shaftTurbineId;
        else delete component.shaftTurbineId;
      }
      // A motor pump is on nobody's shaft (the field is hidden for one)
      if (component.pumpType !== 'compressor') delete component.shaftTurbineId;
      if (properties.ratedInletDensity !== undefined) {
        if (properties.ratedInletDensity > 0) component.ratedInletDensity = properties.ratedInletDensity;
        else delete component.ratedInletDensity;
      }
      if (properties.ratedRpm !== undefined) {
        // The motor's rating only; the running setpoint (`speed`) is the
        // pump's own business and is not touched by an edit
        component.ratedRpm = properties.ratedRpm;
      }
      if (properties.flywheelInertia !== undefined) {
        component.flywheelInertia = properties.flywheelInertia;
      }
      const share = component.pumpType === 'electromagnetic' ? properties.emEfficiency : properties.efficiency;
      if (share !== undefined) component.efficiency = share / 100; // % to 0-1
      if (properties.npshRequired !== undefined) {
        component.npshRequired = properties.npshRequired;
      }
      if (properties.motorElevation !== undefined) {
        component.motorElevation = properties.motorElevation;
      }
      if (properties.initialFill !== undefined) {
        component.initialFill = properties.initialFill === 'dry' ? 'dry' : 'primed';
      }
      if (properties.dischargeCheck !== undefined) {
        component.dischargeCheck = properties.dischargeCheck === true;
      }
    }
    if (properties.pebbleChute !== undefined && component.type === 'pipe') {
      component.pebbleChute = properties.pebbleChute === true;
    }
    if (properties.orientation !== undefined && component.type === 'pump') {
      // Store orientation - rendering handles transforms internally
      (component as any).orientation = properties.orientation;
      // Rotation stays 0 for pumps
      component.rotation = 0;
      // Recalculate port positions based on new orientation
      this.updatePumpPorts(component as PlantComponent);
    }

    // Fluid properties - update initial conditions
    if (properties.initialPressure !== undefined && component.fluid) {
      // Apply minimum steam pressure to keep water above freezing
      component.fluid.pressure = Math.max(properties.initialPressure * 1e5, MIN_STEAM_PRESSURE_PA); // bar to Pa
    }
    if (properties.initialTemperature !== undefined && component.fluid) {
      component.fluid.temperature = properties.initialTemperature + 273.15; // C to K
    }
    if (properties.initialPhase !== undefined && component.fluid) {
      component.fluid.phase = properties.initialPhase;
    }
    if (properties.initialQuality !== undefined && component.fluid) {
      component.fluid.quality = properties.initialQuality; // Already 0-1
    }
    const hxGasBefore = { initialNcg: component.initialNcg, shellInitialNcg: component.shellInitialNcg };
    // NCG (non-condensible gases) - store on component and populate fluid.ncg for rendering
    if (properties.initialNcg !== undefined) {
      component.initialNcg = properties.initialNcg;
      // Also populate fluid.ncg for rendering in construction mode
      // Convert partial pressures (bar) to moles using ideal gas law: n = PV/RT
      // Use V=1 m³ as canonical volume so calculateNcgFraction can recover pressures
      if (component.fluid) {
        const ncgPressures = properties.initialNcg as Record<string, number>;
        const hasNcg = Object.values(ncgPressures).some(p => p > 0);
        if (hasNcg) {
          const ncg = emptyGasComposition();
          const T = component.fluid.temperature || 400; // K
          const V = 1; // m³ - canonical volume for consistent pressure recovery
          const R = 8.314; // J/(mol·K)
          for (const species of ALL_GAS_SPECIES) {
            const P_bar = ncgPressures[species];
            if (P_bar && P_bar > 0) {
              const P_Pa = P_bar * 1e5;
              ncg[species as GasSpecies] = (P_Pa * V) / (R * T);
            }
          }
          component.fluid.ncg = ncg;
          // The moles above were priced over V, so the fluid has to carry V or
          // nothing can read the partial pressure back out of them.
          component.fluid.volume = V;
        } else {
          component.fluid.ncg = undefined;
        }
      }
    }
    // Whatever moved above, restate WHICH pressure fluid.pressure is, so the
    // renderer does not have to guess (see Fluid.steamPressure). A building is
    // the one component that stores the total; everything else stores the
    // steam partial with its gas on top.
    if (component.fluid) {
      const f = component.fluid;
      let ncgPa = 0;
      if (f.ncg && f.volume && f.volume > 0) {
        for (const moles of Object.values(f.ncg) as number[]) {
          if (moles && moles > 0) ncgPa += (moles * 8.314 * (f.temperature || 300)) / f.volume;
        }
      }
      f.steamPressure = component.type === 'building'
        ? Math.max(f.pressure - ncgPa, MIN_STEAM_PRESSURE_PA)
        : f.pressure;
    }
    if (properties.initialLevel !== undefined) {
      component.fillLevel = properties.initialLevel / 100; // % to 0-1

      // (A reactor vessel's core barrel follows in updateCoreBarrel)
      if (component.type === 'reactorVessel') {
        const rv = component as ReactorVesselComponent;
        // Legacy support for old save files
        if ((rv as any).insideBarrelId) {
          const insideBarrel = this.plantState.components.get((rv as any).insideBarrelId) as any;
          if (insideBarrel) {
            insideBarrel.fillLevel = properties.initialLevel / 100;
          }
        }
        if ((rv as any).outsideBarrelId) {
          const outsideBarrel = this.plantState.components.get((rv as any).outsideBarrelId) as any;
          if (outsideBarrel) {
            outsideBarrel.fillLevel = properties.initialLevel / 100;
          }
        }
      }
    }

    // Heat exchanger specific
    if (properties.tubeCount !== undefined) {
      component.tubeCount = properties.tubeCount;
      delete component.realTubeCount;   // legacy: see hxMigrateTubeCount
    }
    if (component.type === 'heatExchanger') {
      // Orientation is encoded in which of width/height is the shell
      // diameter (vertical: width = diameter, height = length; horizontal:
      // swapped - same convention as setHeatExchangerBundleCount and the
      // read path in component-properties.ts)
      const wasVertical = hxIsVertical(component);
      const oldShellDiam = wasVertical ? component.width : component.height;
      const oldShellLen = wasVertical ? component.height : component.width;
      const isVertical = properties.orientation !== undefined
        ? properties.orientation === 'vertical'
        : wasVertical;
      const shellDiam = properties.shellDiameter ?? oldShellDiam;
      const shellLen = properties.shellLength ?? oldShellLen;
      component.width = isVertical ? shellDiam : shellLen;
      component.height = isVertical ? shellLen : shellDiam;
      component.orientation = isVertical ? 'vertical' : 'horizontal';

      if (properties.hxType !== undefined) {
        component.hxType = properties.hxType;
      }
      if (properties.tubeModel !== undefined) {
        if (properties.tubeModel === 'moving-boundary' || properties.tubeModel === 'sectioned') {
          component.tubeModel = properties.tubeModel;
        } else {
          delete component.tubeModel;
        }
      }
      for (const side of ['initialNcg', 'shellInitialNcg'] as const) {
        if (properties[side] !== undefined) setHxGasFill(component as HeatExchangerComponent, side, properties[side], hxGasBefore[side]);
      }
      if (properties.plenumLength !== undefined) {
        // Cap plenum length to shell radius (semi-ellipsoid can't exceed the
        // diameter it matches)
        component.plenumLength = Math.min(properties.plenumLength, shellDiam / 2);
      }
      if (properties.tubePressure !== undefined) {
        component.tubePressureRating = properties.tubePressure;
      }
      if (properties.shellPressure !== undefined) {
        component.shellPressureRating = properties.shellPressure;
        component.pressureRating = properties.shellPressure; // For wall thickness calc
      }
      if (properties.tubeOD !== undefined) {
        component.tubeOD = properties.tubeOD / 1000; // mm to m
      }

      // Rebuild the nozzles when the drawn geometry changed so they stay on
      // the shell (connections survive by port id)
      const geometryChanged = shellDiam !== oldShellDiam || shellLen !== oldShellLen ||
        isVertical !== wasVertical || properties.plenumLength !== undefined ||
        properties.hxType !== undefined;
      if (properties.bundleCount !== undefined || geometryChanged) {
        const newCount = properties.bundleCount !== undefined
          ? Math.max(1, Math.round(properties.bundleCount))
          : hxBundleCount(component as { bundleCount?: number });
        this.setHeatExchangerBundleCount(component as HeatExchangerComponent, newCount);
      }
    }

    // Condenser specific
    if (properties.coolingCapacity !== undefined) {
      component.coolingCapacity = properties.coolingCapacity * 1e6; // MW to W
    }
    if (properties.gasOutletTemperature !== undefined) {
      component.gasOutletTemperature = properties.gasOutletTemperature + 273.15; // C to K
    }
    if (properties.coolsGas !== undefined && !!properties.coolsGas !== !!component.coolsGas) {
      // Steam to gas or back: it starts over full of what it now cools
      component.coolsGas = !!properties.coolsGas;
      component.fluid = component.coolsGas
        ? { temperature: component.gasOutletTemperature ?? 303.15, pressure: MIN_STEAM_PRESSURE_PA, phase: 'vapor', quality: 1, flowRate: 0 }
        : { temperature: saturationTemperature(5000), pressure: 5000, phase: 'two-phase', quality: 0, flowRate: 0 };
      if (component.coolsGas) component.fillLevel = 0; else delete component.fillLevel;
    }
    if (properties.coolingWaterTemp !== undefined) {
      component.coolingWaterTemp = properties.coolingWaterTemp + 273.15; // C to K
    }
    if (properties.coolingWaterFlow !== undefined) {
      component.coolingWaterFlow = properties.coolingWaterFlow;
    }
    if (properties.operatingPressure !== undefined) {
      const pressure = properties.operatingPressure * 1e5; // bar to Pa
      // Moved to a new operating point, it starts there; edited for anything
      // else, it keeps the pressure it is at
      const before = component.operatingPressure ?? component.fluid?.pressure;
      if (component.fluid && !(Math.abs(pressure - before) <= 1e-6 * pressure)) component.fluid.pressure = pressure;
      component.operatingPressure = pressure;
    }
    // Record-keeping only: the condensate pump is created (or not) when the
    // condenser is first placed; toggling later does not add/remove it
    if (properties.includesPump !== undefined && component.type === 'condenser') {
      component.includesPump = properties.includesPump;
    }

    // Turbine/turbine-driven-pump specific
    if (properties.ratedPower !== undefined) {
      component.ratedPower = properties.ratedPower * 1e6; // MW to W
    }
    if (component.type === 'turbine-generator') {
      if (properties.turbineType !== undefined && properties.turbineType !== (component.turbineType ?? 'steam')) {
        component.turbineType = properties.turbineType;
        // The casing starts over full of what the machine now works on
        const gas = properties.turbineType === 'gas';
        for (const f of [component.inletFluid, component.outletFluid]) {
          if (!f) continue;
          Object.assign(f, gas ? { temperature: 600, pressure: MIN_STEAM_PRESSURE_PA, phase: 'vapor', quality: 1 }
            : { temperature: saturationTemperature(5000), pressure: 5000, phase: 'vapor', quality: 1 });
        }
        delete component.designConeConstant;
        delete component.designStageDrops;
      }
      if (properties.ratedGasFlow !== undefined && component.turbineType === 'gas' &&
          properties.ratedGasFlow !== component.ratedSteamFlow) {
        component.ratedSteamFlow = properties.ratedGasFlow;
        delete component.designConeConstant;   // frozen afresh at the next start
      }
      if (properties.bypassValveId !== undefined) {
        if (properties.bypassValveId) component.bypassValveId = properties.bypassValveId;
        else delete component.bypassValveId;
      }
    }
    if (properties.inletPressure !== undefined && component.inletFluid) {
      if (component.turbineType === 'gas') {
        // Its casing holds gas at exhaust pressure (inletFluid is the trace of
        // vapour in it); the inlet pressure is only ever its design point
        if (properties.inletPressure * 1e5 !== component.designInletPressure) delete component.designConeConstant;
        component.designInletPressure = properties.inletPressure * 1e5;
      } else {
        const pressure = properties.inletPressure * 1e5; // bar to Pa
        // A steam-driven pump's dialog shows the pressure it is rated at; one
        // left as it was is no reason to put the live steam back to it
        const before = component.type === 'turbine-driven-pump' ? component.designInletPressure : undefined;
        if (!(Math.abs(pressure - before) <= 1e-6 * pressure)) component.inletFluid.pressure = pressure;
        if (component.type === 'turbine-driven-pump') component.designInletPressure = pressure;
      }
    }
    // Design point for the turbine's swallowing capacity - sticky, separate
    // from the (live) inlet condition. 0 = clear it, so the factory freezes
    // it again at the next simulation start.
    if (properties.designInletPressure !== undefined && component.type === 'turbine-generator') {
      if (properties.designInletPressure > 0) {
        component.designInletPressure = properties.designInletPressure * 1e5; // bar to Pa
      } else {
        delete component.designInletPressure;
      }
    }
    if (properties.exhaustPressure !== undefined && component.outletFluid) {
      component.outletFluid.pressure = properties.exhaustPressure * 1e5; // bar to Pa
    }
    if (properties.turbineEfficiency !== undefined) {
      component.turbineEfficiency = properties.turbineEfficiency / 100; // % to 0-1
      // Also update 'efficiency' for turbine-generator which uses that name
      if (component.efficiency !== undefined) {
        component.efficiency = properties.turbineEfficiency / 100;
      }
    }
    // An edit to anything the stage efficiency curve's design point was built
    // from invalidates it, so the factory freezes it again at the next start
    // (stampTurbineStageDesign). Leaving it would size a re-rated machine's
    // blading for the duty of the old one.
    if (component.type === 'turbine-generator' &&
        ['inletPressure', 'exhaustPressure', 'turbineEfficiency', 'stages',
          ...turbineExtractionSlots().map(extractionSlotField)]
          .some(k => properties[k] !== undefined)) {
      delete component.designStageDrops;
    }
    // Blading. The diameter is sticky in the sense that absent means "size
    // each stage for its own optimum", so 0 in the dialog clears it rather
    // than declaring a zero-diameter rotor; the degree of reaction and the
    // pole count are plain numbers the factory reads every build.
    if (component.type === 'turbine-generator') {
      if (properties.generatorEnd !== undefined) component.generatorEnd = properties.generatorEnd;
      if (properties.bladeDiameter !== undefined) {
        if (properties.bladeDiameter > 0) component.bladeDiameter = properties.bladeDiameter;
        else delete component.bladeDiameter;
      }
      if (properties.degreeOfReaction !== undefined) {
        component.degreeOfReaction = properties.degreeOfReaction / 100;  // % to 0-1
      }
      if (properties.generatorPoles !== undefined) {
        component.generatorPoles = Number(properties.generatorPoles);
      }
      if (properties.bladeRows !== undefined) {
        if (properties.bladeRows > 0) component.bladeRows = Math.round(properties.bladeRows);
        else delete component.bladeRows;
      }
    }
    if (properties.generatorEfficiency !== undefined) {
      component.generatorEfficiency = properties.generatorEfficiency / 100; // % to 0-1
    }
    if (properties.pumpEfficiency !== undefined) {
      component.pumpEfficiency = properties.pumpEfficiency / 100; // % to 0-1
    }
    if (properties.governorValve !== undefined) {
      component.governorValve = properties.governorValve / 100; // % to 0-1
    }
    // Turbine-generator rotor and protection (electrical model); stored in
    // the dialog's own units - the electrical build converts
    if (component.type === 'turbine-generator') {
      for (const key of ['terminalVoltage', 'inertiaH', 'speedDroop', 'overspeedTrip']) {
        if (properties[key] !== undefined) component[key] = properties[key];
      }
      if (properties.speedGovernor !== undefined) component.speedGovernor = !!properties.speedGovernor;
    }
    if (properties.stages !== undefined) {
      component.stages = properties.stages;
    }
    if (properties.ratedPumpFlow !== undefined && component.type === 'turbine-driven-pump') {
      component.ratedPumpFlow = properties.ratedPumpFlow;
    }
    // Turbine-generator / turbine-driven-pump orientation: the port layouts
    // are mirror-symmetric in x, so flipping orientation mirrors every port
    if (properties.orientation !== undefined &&
        (component.type === 'turbine-generator' || component.type === 'turbine-driven-pump') &&
        properties.orientation !== component.orientation) {
      component.orientation = properties.orientation;
      for (const port of component.ports as Port[]) {
        port.position.x = -port.position.x;
      }
    }
    // Warehouse: plan size and the stock itself. Every dialog field is
    // written here (the switchyard's is not, which is why editing one trips
    // the round-trip audit - do not copy that).
    if (component.type === 'warehouse') {
      const warehouse = component as unknown as WarehouseComponent;
      if (!warehouse.stock) warehouse.stock = { pipeMeters: 0, components: [] };
      if (properties.width !== undefined) warehouse.width = properties.width;
      if (properties.depth !== undefined) warehouse.depth = properties.depth;
      if (properties.stockPipeMeters !== undefined) {
        warehouse.stock.pipeMeters = properties.stockPipeMeters;
      }
      if (properties.stockPipeSpec !== undefined) {
        warehouse.stock.pipeSpec = properties.stockPipeSpec || undefined;
      }
      if (properties.stockLines !== undefined) {
        warehouse.stock.components = parseStockLines(properties.stockLines);
      }
    }

    // Switchyard wiring
    if (properties.connectedGenerator !== undefined && component.type === 'switchyard') {
      component.connectedGeneratorId = properties.connectedGenerator || undefined;
    }

    // Turbine extraction ports. A slot the edit doesn't mention keeps its
    // current pressure, so a partial edit (Jack's tool sends only the fields
    // it changes) can't wipe the other slots. No pressure-range validation
    // here: the staged expansion only credits bleeds strictly inside the
    // machine's live (P_out, P_in) range, so an out-of-range setting is
    // inert, not invalid - and validating against a stale post-trip inlet
    // pressure is how extraction edits used to vanish without a trace.
    if (component.type === 'turbine-generator' &&
        turbineExtractionSlots().some(s => properties[extractionSlotField(s)] !== undefined)) {
      const currentPressure = (slotId: string): number =>
        (component.extractionPorts as ExtractionPort[] | undefined)
          ?.find(p => p.id === slotId)?.pressure ?? 0;

      const extractionPorts: ExtractionPort[] = [];
      for (const slot of turbineExtractionSlots()) {
        const slotId = extractionSlotPortId(slot);
        const edited = properties[extractionSlotField(slot)];
        const pressure = edited !== undefined ? Number(edited) * 1e5 : currentPressure(slotId);
        if (pressure > 0) {
          extractionPorts.push({ id: slotId, pressure });
        }
      }
      // Sort by pressure descending (highest first, closest to the inlet)
      extractionPorts.sort((a, b) => b.pressure - a.pressure);

      // A slot being zeroed may still have piping on its port - refuse
      // loudly rather than silently orphan the connection
      const keptPortIds = new Set(extractionPorts.map(e => `${component.id}-${e.id}`));
      const orphaned = (component.ports as Port[]).find(p =>
        p.id.includes('-extraction-') && !keptPortIds.has(p.id) && p.connectedTo);
      if (orphaned) {
        console.error(
          `[Construction] Cannot remove extraction port ${orphaned.id}: it is still ` +
          `connected to ${orphaned.connectedTo}. Delete that connection first.`);
        return false;
      }

      component.extractionPorts = extractionPorts.length > 0 ? extractionPorts : undefined;
      this.syncTurbineExtractionPortObjects(component);
    }

    // Core-specific properties
    if (properties.diameter !== undefined && component.fuelRodCount !== undefined) {
      // This is a core (vessel with fuel)
      component.innerDiameter = properties.diameter;
    }
    if (properties.controlRodBanks !== undefined) {
      component.controlRodCount = properties.controlRodBanks;
    }
    if (properties.startCritical !== undefined) {
      component.startCritical = properties.startCritical !== false;
    }
    if (properties.initialRodPosition !== undefined && component.controlRodPosition !== undefined) {
      // 0 = fully inserted, 1 = fully withdrawn (was stored inverted before)
      component.controlRodPosition = properties.initialRodPosition / 100;
    }
    if (properties.rodDiameter !== undefined) {
      component.rodDiameter = properties.rodDiameter;
    }
    if (properties.enrichmentPct !== undefined) Object.assign(component, fuelFromDialog(properties));
    if (properties.autoPoison !== undefined) {
      component.autoPoison = properties.autoPoison !== false;
      if (properties.autoPoison === false && properties.burnablePoisonPcm !== undefined) {
        component.burnablePoisonPcm = properties.burnablePoisonPcm;
      } else {
        delete component.burnablePoisonPcm;
      }
    }
    if (properties.startupSourceNps !== undefined) {
      component.startupSourceNps = properties.startupSourceNps;
    }
    if (properties.rodPitch !== undefined) {
      component.rodPitch = properties.rodPitch;
      // Recalculate fuel rod count if pitch changed
      if (component.innerDiameter) {
        const pitch_m = properties.rodPitch / 1000;
        const coreArea = Math.PI * Math.pow(component.innerDiameter / 2, 2);
        const pitchArea = pitch_m * pitch_m;
        component.fuelRodCount = Math.floor(coreArea / pitchArea * 0.9);
      }
    }
    if (properties.thermalPower !== undefined) {
      component.thermalPower = properties.thermalPower * 1e6; // MW to W
    }
    if (properties.cladThickness !== undefined) {
      component.cladThickness = properties.cladThickness; // mm
    }
    if (properties.cladMaterial !== undefined) {
      component.cladMaterial = properties.cladMaterial;
    }
    if (properties.steelPct !== undefined) {
      component.steelFraction = properties.steelPct / 100;
    }
    if (properties.reflectorSteelPct !== undefined) component.reflectorSteel = properties.reflectorSteelPct / 100;
    if (properties.gapFill !== undefined) component.gapFill = properties.gapFill;
    if (properties.coreBaffle !== undefined) {
      component.coreBaffle = properties.coreBaffle;
    }
    if (properties.pelletCladGap !== undefined) {
      component.pelletCladGap = properties.pelletCladGap; // microns, 0 = closed
    }
    if (properties.fuelForm !== undefined) {
      component.fuelForm = properties.fuelForm;
    }
    if (properties.pebbleDiameter !== undefined) {
      component.pebbleDiameter = properties.pebbleDiameter; // mm
    }
    if (properties.pebbleCount !== undefined) {
      component.pebbleCount = properties.pebbleCount;
    }
    if (properties.heavyMetalPerPebble !== undefined) {
      component.heavyMetalPerPebble = properties.heavyMetalPerPebble; // g
    }
    if (properties.trisoDefectFraction !== undefined) {
      component.trisoDefectFraction = properties.trisoDefectFraction;
    }
    if (properties.kernelMaterial !== undefined) {
      component.kernelMaterial = properties.kernelMaterial;
    }
    if (properties.reflectorThickness !== undefined) {
      component.reflectorThickness = properties.reflectorThickness; // m
    }

    // Reactor vessel-specific properties
    if (component.type === 'reactorVessel') {
      if (properties.innerDiameter !== undefined) {
        component.innerDiameter = properties.innerDiameter;
      }
      if (properties.barrelDiameter !== undefined) {
        component.barrelDiameter = properties.barrelDiameter;
      }
      if (properties.barrelThickness !== undefined) {
        component.barrelThickness = properties.barrelThickness;
      }
      if (properties.barrelBottomGap !== undefined) {
        component.barrelBottomGap = properties.barrelBottomGap;
      }
      if (properties.barrelTopGap !== undefined) {
        component.barrelTopGap = properties.barrelTopGap;
      }
      if (properties.bottomPenetrations !== undefined) {
        component.bottomPenetrations = Math.round(properties.bottomPenetrations);
      }
      if (properties.bottomPenetrationDiameter !== undefined) {
        component.bottomPenetrationDiameter = properties.bottomPenetrationDiameter / 1000; // mm to m
      }
      if (properties.pressureRating !== undefined) {
        component.pressureRating = properties.pressureRating;
      }

      // Recalculate volumes when geometry changes
      const rv = component as ReactorVesselComponent;
      // ...and the wall, which follows the design pressure, the bore and the
      // code (the NQA-1 box) exactly as at creation
      rv.wallThickness = designWallThickness({
        pressureBar: rv.pressureRating ?? 175, diameter: rv.innerDiameter, measuredOn: 'inner',
        form: 'welded', nqa1: (rv as { nqa1?: boolean }).nqa1 ?? true,
        material: (rv as { material?: string }).material, label: rv.label,
      });
      const barrelHeight = barrelHeightFromGaps(rv);
      const { core: coreVolume, outside: downcomerVolume, barrelInnerRadius: barrelInnerR } =
        reactorVolumes(rv, barrelHeight);

      // Update volumes on vessel and core barrel
      (component as any).volume = downcomerVolume;
      if (rv.coreBarrelId) {
        const coreBarrel = this.plantState.components.get(rv.coreBarrelId) as any;
        if (coreBarrel) {
          coreBarrel.volume = coreVolume;
          coreBarrel.innerDiameter = barrelInnerR * 2;
          coreBarrel.height = barrelHeight;
        }
      }
    }

    // Controller-specific properties
    if (component.type === 'controller' && component.controllerType === 'trip') {
      const { conditions, actions, delay } = properties;
      component.trip = { ...component.trip, ...(conditions ? { conditions } : {}), ...(actions ? { actions } : {}), ...(delay !== undefined ? { delay } : {}) };
    } else if (component.type === 'controller' && (component as any).controllerType === 'pid') {
      // Rebuild the pid config from the dialog fields, preserving the
      // advanced bits the dialog doesn't expose (feedforward, manual gains,
      // runtime mode)
      const existing = (component as ControllerComponent).pid;
      if (properties.sensorKind !== undefined && properties.actuatorKind !== undefined) {
        const rebuilt = buildPidConfigFromProps(properties);
        rebuilt.feedforward = existing?.feedforward;
        rebuilt.gains = existing?.gains;
        rebuilt.mode = existing?.mode;
        rebuilt.manualOutput = existing?.manualOutput;
        (component as ControllerComponent).pid = rebuilt;
      }
    } else if (component.type === 'controller') {
      if (properties.connectedCore !== undefined) {
        component.connectedCoreId = properties.connectedCore || undefined;
      }
      if (!component.setpoints) {
        component.setpoints = { highPower: 125, lowPower: 12, highFuelTemp: 0.95, lowCoolantFlow: 10 };
      }
      if (properties.highPower !== undefined) {
        component.setpoints.highPower = properties.highPower;
      }
      if (properties.lowPower !== undefined) {
        component.setpoints.lowPower = properties.lowPower;
      }
      if (properties.highFuelTemp !== undefined) {
        component.setpoints.highFuelTemp = properties.highFuelTemp / 100; // % to 0-1
      }
      if (properties.lowCoolantFlow !== undefined) {
        component.setpoints.lowCoolantFlow = properties.lowCoolantFlow;
      }
    }

    // Cross-vessel hot-duct insulation: narrows the gas bore, so the stored
    // inner volume follows it
    if (component.type === 'crossVessel' &&
        (properties.innerInsulationThickness !== undefined ||
         properties.innerInsulationConductivity !== undefined)) {
      if (properties.innerInsulationThickness !== undefined) {
        component.innerInsulationThickness = properties.innerInsulationThickness;
      }
      if (properties.innerInsulationConductivity !== undefined) {
        component.innerInsulationConductivity = properties.innerInsulationConductivity;
      }
      if (component.innerVolume !== undefined) {
        const bore = crossVesselInsulation(component as any).gasBore;
        component.innerVolume = Math.PI * (bore / 2) ** 2 * component.length;
      }
    }

    // Cross-vessel walls follow the rating and the code like every other wall
    // (the factory builds the annulus volume from them)
    if (component.type === 'crossVessel' &&
        (properties.pressureRating !== undefined || properties.nqa1 !== undefined ||
         properties.material !== undefined)) {
      Object.assign(component, crossVesselWalls(
        component.pressureRating, component.outerDiameter, component.innerDiameter,
        component.nqa1 ?? true, component.material));
      component.wallThickness = component.outerWallThickness;
      delete component.outerWallThickness;
    }

    if (vesselBefore) this.updateCoreBarrel(component as ReactorVesselComponent, vesselBefore);

    // A turbine edited to a new duty is rated for it. Only when the duty
    // itself moved: a design may state its own rated flow, and renaming the
    // machine must not replace it.
    const rating = turbineRatingInputs(component);
    const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
    if (rating && !(ratingBefore && rating.flat().length === ratingBefore.flat().length &&
        rating.flat().every((v, i) => same(v as number, ratingBefore.flat()[i] as number)))) {
      component.ratedSteamFlow = ratedSteamFlowFor(...rating);
    }

    console.log(`[Construction] Updated component ${componentId}`);
    return true;
  }

  /** What a reactor vessel's dialog sets that its core barrel shares. */
  private reactorConditions(rv: ReactorVesselComponent) {
    return {
      barrelBottom: (rv.elevation ?? 0) + reactorBarrelExtent({ ...rv, wallThickness: 0 }).bottom,
      pressure: rv.fluid?.pressure,
      temperature: rv.fluid?.temperature,
      level: rv.fillLevel,
      ncg: JSON.stringify(rv.initialNcg ?? {}),
    };
  }

  /**
   * Carry a vessel edit to the core region inside it. Only what the edit
   * CHANGED: the dialog submits every field, and a core may stand at its own
   * temperature and quality (a boiling core, or a plant paused mid-run), which
   * an edit to something else must not wipe. "Changed" is by more than the
   * dialog's own rounding.
   */
  private updateCoreBarrel(rv: ReactorVesselComponent, before: ReturnType<ConstructionManager['reactorConditions']>): void {
    const barrel = rv.coreBarrelId
      ? this.plantState.components.get(rv.coreBarrelId) as CoreBarrelComponent | undefined : undefined;
    if (!barrel) return;
    const now = this.reactorConditions(rv);
    const changed = (a: number | undefined, b: number | undefined, by: number): b is number =>
      b !== undefined && (a === undefined || Math.abs(b - a) > by);

    barrel.elevation = (barrel.elevation ?? 0) + now.barrelBottom - before.barrelBottom;
    barrel.thickness = rv.barrelThickness;
    barrel.bottomGap = rv.barrelBottomGap;
    barrel.topGap = rv.barrelTopGap;
    if (now.ncg !== before.ncg) barrel.initialNcg = rv.initialNcg;

    const fluid = barrel.fluid;
    if (!fluid) return;
    if (changed(before.pressure, now.pressure, 1e-4 * (before.pressure ?? 0))) {
      fluid.pressure = fluid.steamPressure = now.pressure;
    }
    if (changed(before.temperature, now.temperature, 0.06)) fluid.temperature = now.temperature;
    if (changed(before.level, now.level, 1e-3)) {
      barrel.fillLevel = now.level;
      fluid.phase = now.level <= 0 ? 'vapor' : now.level >= 1 ? 'liquid' : 'two-phase';
      // 0 on a two-phase core region: filled to its level at build
      fluid.quality = now.level <= 0 ? 1 : 0;
    }
  }

  /**
   * Get a component by ID
   */
  getComponent(componentId: string): PlantComponent | undefined {
    return this.plantState.components.get(componentId);
  }

  /**
   * Add core properties to an existing container (tank/vessel).
   * This makes the container render with fuel rods inside, like the demo plant's reactor vessel.
   * Returns { success: boolean, error?: string } to provide error messages for display.
   */
  /** `note`: something about it that went in which the player should know. */
  addCoreToContainer(containerId: string, coreProperties: Record<string, any>): { success: boolean; error?: string; note?: string } {
    const container = this.plantState.components.get(containerId) as Record<string, any>;
    if (!container) {
      const error = `Container ${containerId} not found`;
      console.error(`[Construction] Cannot add core: ${error}`);
      return { success: false, error };
    }

    // A core must go into a reactor vessel, vessel, or tank - never a building.
    // (The placement path once routed cores here with the containment building
    // as the target, silently fueling the building.)
    if (container.type === 'building') {
      const error = `Cannot install a core directly in building '${container.label || containerId}' - place it inside a reactor vessel (click the vessel itself)`;
      console.error(`[Construction] ${error}`);
      return { success: false, error };
    }

    console.log(`[Construction] addCoreToContainer: target='${containerId}' (${container.type}), ` +
      `thermalPower=${coreProperties.thermalPower} MWt, diameter=${coreProperties.diameter} m, ` +
      `enrichment=${coreProperties.enrichmentPct}%, rods@${coreProperties.initialRodPosition}%`);

    // Determine the available diameter for the core
    let availableDiameter: number;
    if (container.type === 'reactorVessel') {
      // For reactor vessels, core must fit inside the barrel
      // barrelDiameter is center-line diameter, so inner diameter = barrelDiameter - barrelThickness/2
      availableDiameter = container.barrelDiameter - container.barrelThickness / 2;
    } else {
      availableDiameter = container.innerDiameter || container.width || 3.37;
    }

    // How it is cut up, and its rod banks. (Fields nobody gave stay as they are.)
    const barrel = container.type === 'reactorVessel' ? this.plantState.components.get(container.coreBarrelId) as CoreBarrelComponent | undefined : undefined;
    const levels = coreProperties.axialNodes ?? barrel?.axialNodes ?? 1, rings = coreProperties.radialRings ?? barrel?.radialRings ?? 1;
    const rodBanks: RodBank[] = coreProperties.rodBanks ?? barrel?.rodBanks ?? [];
    if (levels * rings > 1) {
      const wrong = !barrel ? CUT_NEEDS_BARREL : rodBankProblem(rodBanks, rings);
      if (wrong) return { success: false, error: wrong };
    }
    const recut = !!barrel && levels !== (barrel.axialNodes ?? 1);
    const readers = recut ? coreReaders(this.plantState, barrel.id) : [];
    const gone = readers.filter(r => r.level > levels);
    if (gone.length) {
      return { success: false, error: `${gone.map(r => r.label).join(', ')} reads a level of this core there would no longer be. Have it read another first.` };
    }

    const noFuel = fuelProblem(fuelFromDialog(coreProperties));
    if (noFuel) return { success: false, error: noFuel };

    // Calculate actual fuel rod count from diameter and pitch (for simulation)
    const coreDiameter = coreProperties.diameter || availableDiameter;

    // Validate that core fits
    if (coreDiameter > availableDiameter) {
      const error = `Core diameter (${coreDiameter.toFixed(2)}m) exceeds available space (${availableDiameter.toFixed(2)}m) in ${container.label || containerId}`;
      console.error(`[Construction] ${error}`);
      return { success: false, error };
    }

    const isPebbleBed = coreProperties.fuelForm === 'pebbles';
    const liquid = portCoolant(container as PlantComponent, '');
    if (liquid && !isPebbleBed) {
      const holds = `${container.label || containerId} holds ${coolantById(liquid).name}`;
      const no = amongRods(liquid, coreProperties.cladMaterial);
      if (no) return { success: false, error: `${holds}: ${no}` };
    }
    if (liquid && isPebbleBed && liquid !== 'flibe') {
      return { success: false, error: `${container.label || containerId} holds ${coolantById(liquid).name}; among pebbles it has to be FLiBe` };
    }
    const rodPitch = coreProperties.rodPitch || 12.6; // mm
    const pitch_m = rodPitch / 1000;
    const coreArea = Math.PI * Math.pow(coreDiameter / 2, 2);
    const pitchArea = pitch_m * pitch_m;
    const actualFuelRodCount = isPebbleBed ? 0 : Math.floor(coreArea / pitchArea * 0.9);

    // A core in a tank stands on its own bottom elevation; one that would
    // stick out of the top is refused, like one that is too wide. (A reactor
    // vessel's core is fitted to its barrel below.)
    const activeFuelHeight = coreProperties.height || 3.66;
    if (container.type !== 'reactorVessel') {
      const bottom = coreProperties.coreBottomElevation ?? 0.5;
      if (bottom + activeFuelHeight > container.height) {
        const error = `A ${activeFuelHeight} m core standing ${bottom} m off the floor does not fit in ` +
          `${container.label || containerId}, which is ${container.height} m tall`;
        console.error(`[Construction] ${error}`);
        return { success: false, error };
      }
      container.activeFuelHeight = activeFuelHeight;
      container.coreBottomElevation = bottom;
    }

    // Add fuel rod properties to the container
    // fuelRodCount is for VISUAL rendering (8-12 rods look good)
    // actualFuelRodCount is the real count for simulation
    container.fuelRodCount = 8; // Visual count for rendering (like demo plant)
    container.actualFuelRodCount = actualFuelRodCount; // Real count for simulation
    container.fuelTemperature = 600 + 273.15; // Initial fuel temp in K
    container.controlRodCount = coreProperties.controlRodBanks || 4;
    // 0 = fully inserted, 1 = fully withdrawn - same convention as the
    // simulation and renderer (this used to be stored inverted). With
    // startCritical the factory overrides it with the solved critical
    // position at simulation build.
    container.controlRodPosition = (coreProperties.initialRodPosition ?? 50) / 100;
    container.startCritical = coreProperties.startCritical !== false;

    // Store additional core properties for reference
    container.coreDiameter = coreDiameter; // Actual core diameter
    container.rodDiameter = coreProperties.rodDiameter || 9.5; // mm
    container.rodPitch = rodPitch; // mm
    container.cladThickness = coreProperties.cladThickness ?? 0.6; // mm
    container.pelletCladGap = coreProperties.pelletCladGap ?? 0; // microns, 0 = closed
    container.coreBaffle = coreProperties.coreBaffle !== false;
    Object.assign(container, rodMaterials(coreProperties));
    container.thermalPower = (coreProperties.thermalPower || 3000) * 1e6; // W
    container.coreHeight = coreProperties.height; // Core height (may be less than container height)
    // Fuel design - drives lattice-derived reactivity coefficients
    Object.assign(container, fuelFromDialog(coreProperties));
    // Burnable poison: absent = auto-sized by the factory for shutdown
    // margin at the initial conditions; present = user-set worth (pcm)
    container.autoPoison = coreProperties.autoPoison !== false;
    if (coreProperties.autoPoison === false && coreProperties.burnablePoisonPcm !== undefined) {
      container.burnablePoisonPcm = coreProperties.burnablePoisonPcm;
    } else {
      delete container.burnablePoisonPcm;
    }
    // Installed startup neutron source (n/s)
    container.startupSourceNps = coreProperties.startupSourceNps ?? 1e9;
    // Pebble-bed fuel form (graphite-moderated TRISO bed; see htgr preset)
    if (isPebbleBed) {
      container.fuelForm = 'pebbles';
      container.pebbleDiameter = coreProperties.pebbleDiameter ?? 60; // mm
      container.pebbleCount = coreProperties.pebbleCount ?? 400000;
      container.heavyMetalPerPebble = coreProperties.heavyMetalPerPebble ?? 7; // g
      container.trisoDefectFraction = coreProperties.trisoDefectFraction ?? DEFAULT_TRISO_DEFECT_FRACTION;
      container.kernelMaterial = coreProperties.kernelMaterial ?? DEFAULT_TRISO_KERNEL;
      container.reflectorThickness = coreProperties.reflectorThickness ?? 0.8; // m
    } else {
      // (a pebble core edited into a rod one)
      delete container.fuelForm;
      delete container.reflectorThickness;
    }

    // If the container is a tank, convert it to a vessel type for proper rendering
    // (vessels render with domes and fuel rods, tanks don't have domes by default)
    if (container.type === 'tank') {
      container.type = 'vessel';
      // Add vessel-specific properties
      container.innerDiameter = container.width;
      container.wallThickness = container.wallThickness || 0.2; // 20cm for reactor vessel
      container.hasDome = true;
      container.hasBottom = true;
    }

    // Calculate and subtract fuel volume from the core region
    // (pebble beds: the factory subtracts the bed volume itself at sim build)
    const rodDiameter_m = (coreProperties.rodDiameter || 9.5) / 1000; // mm to m
    const coreHeight_m = coreProperties.height || 3.66; // Default to typical PWR height
    const singleRodVolume = Math.PI * Math.pow(rodDiameter_m / 2, 2) * coreHeight_m;
    const totalFuelRodVolume = singleRodVolume * actualFuelRodCount;

    // Store the fuel rod volume for reference
    container.fuelRodVolume = totalFuelRodVolume;

    // For reactor vessels with new architecture, update core barrel properties
    if (container.type === 'reactorVessel') {
      const rv = container as ReactorVesselComponent;
      if (rv.coreBarrelId) {
        const coreBarrel = this.plantState.components.get(rv.coreBarrelId) as CoreBarrelComponent;
        if (coreBarrel) {
          // Get active fuel height and bottom elevation from core properties
          let activeFuelHeight = coreProperties.height || coreBarrel.height;
          let coreBottomElevation = coreProperties.coreBottomElevation ?? 0.5;

          // Rods are only thermally coupled to the core barrel region, so
          // they may not extend past its top: limit bottom elevation, then
          // fuel height, to fit within the barrel.
          if (coreBottomElevation >= coreBarrel.height) {
            console.warn(`[Construction] Core bottom elevation ${coreBottomElevation}m exceeds barrel height ${coreBarrel.height}m; resetting to 0.`);
            coreBottomElevation = 0;
          }
          const coreTopElevation = coreBottomElevation + activeFuelHeight;
          if (coreTopElevation > coreBarrel.height) {
            const limited = coreBarrel.height - coreBottomElevation;
            console.warn(`[Construction] Core does not fit in barrel: bottom=${coreBottomElevation}m + height=${activeFuelHeight}m = ${coreTopElevation}m exceeds barrel height ${coreBarrel.height}m. Limiting fuel height to ${limited.toFixed(2)}m.`);
            activeFuelHeight = limited;
          }

          // Transfer fuel properties to the core barrel
          coreBarrel.fuelRodCount = container.fuelRodCount;
          coreBarrel.actualFuelRodCount = actualFuelRodCount;
          coreBarrel.fuelTemperature = container.fuelTemperature;
          coreBarrel.controlRodCount = container.controlRodCount;
          coreBarrel.controlRodPosition = container.controlRodPosition;
          coreBarrel.activeFuelHeight = activeFuelHeight;
          coreBarrel.coreBottomElevation = coreBottomElevation;
          // Fuel design also belongs on the barrel: the simulation factory
          // reads rod geometry, enrichment, thermal power, and pebble fields
          // from the fuel-bearing component (the barrel in this architecture)
          (coreBarrel as any).rodDiameter = container.rodDiameter;
          (coreBarrel as any).rodPitch = container.rodPitch;
          (coreBarrel as any).cladThickness = container.cladThickness;
          (coreBarrel as any).pelletCladGap = container.pelletCladGap;
          coreBarrel.coreBaffle = container.coreBaffle;
          for (const what of ['cladMaterial', 'plutonium', 'steelFraction', 'reflectorSteel', 'gapFill']) (coreBarrel as any)[what] = container[what];
          (coreBarrel as any).coreDiameter = container.coreDiameter;
          Object.assign(coreBarrel, fuelFromDialog(coreProperties));
          (coreBarrel as any).autoPoison = container.autoPoison;
          if (container.burnablePoisonPcm !== undefined) {
            (coreBarrel as any).burnablePoisonPcm = container.burnablePoisonPcm;
          } else {
            delete (coreBarrel as any).burnablePoisonPcm;
          }
          (coreBarrel as any).startupSourceNps = container.startupSourceNps;
          (coreBarrel as any).startCritical = container.startCritical;
          (coreBarrel as any).thermalPower = container.thermalPower;
          // Where its levels end and how its power is shared were stated for the cut it had
          if (recut) delete coreBarrel.axialBounds;
          if (rings !== (coreBarrel.radialRings ?? 1)) delete coreBarrel.radialBounds;
          if (recut || rings !== (coreBarrel.radialRings ?? 1)) delete coreBarrel.powerShape;
          if (levels > 1) coreBarrel.axialNodes = levels; else delete coreBarrel.axialNodes;
          if (rings > 1) coreBarrel.radialRings = rings; else delete coreBarrel.radialRings;
          if (levels * rings > 1 && rodBanks.length) coreBarrel.rodBanks = rodBanks; else delete coreBarrel.rodBanks;
          if (container.fuelForm === 'pebbles') {
            (coreBarrel as any).fuelForm = 'pebbles';
            (coreBarrel as any).pebbleDiameter = container.pebbleDiameter;
            (coreBarrel as any).pebbleCount = container.pebbleCount;
            (coreBarrel as any).heavyMetalPerPebble = container.heavyMetalPerPebble;
            (coreBarrel as any).trisoDefectFraction = container.trisoDefectFraction;
            (coreBarrel as any).kernelMaterial = container.kernelMaterial;
            (coreBarrel as any).reflectorThickness = container.reflectorThickness;
          } else {
            delete (coreBarrel as any).fuelForm;
            delete (coreBarrel as any).reflectorThickness;
          }
          // Clear from vessel (they belong on core barrel now)
          delete (container as any).fuelRodCount;
          delete (container as any).actualFuelRodCount;
          delete (container as any).fuelTemperature;
          console.log(`[Construction] Transferred core properties to core barrel ${rv.coreBarrelId} (fuel: ${coreBottomElevation}m to ${coreBottomElevation + activeFuelHeight}m, ${coreBarrel.controlRodCount} control rod banks)`);
          delete (container as any).controlRodCount;
          delete (container as any).controlRodPosition;
        }
      }
      // Legacy support for old save files
      if ((rv as any).insideBarrelId) {
        const insideBarrel = this.plantState.components.get((rv as any).insideBarrelId) as Record<string, any>;
        if (insideBarrel && insideBarrel.volume !== undefined) {
          const originalVolume = insideBarrel.volume;
          insideBarrel.volume = Math.max(0, originalVolume - totalFuelRodVolume);
          console.log(`[Construction] Adjusted core region volume: ${originalVolume.toFixed(2)} - ${totalFuelRodVolume.toFixed(2)} = ${insideBarrel.volume.toFixed(2)} m³`);
        }

        // Also reduce the barrel opening flow areas to account for fuel rods blocking flow
        const fuelRodCrossSection = Math.PI * Math.pow(rodDiameter_m / 2, 2) * actualFuelRodCount;
        const insideBarrelId = (rv as any).insideBarrelId as string;
        const outsideBarrelId = (rv as any).outsideBarrelId as string;

        // Find and update internal connections between barrel regions
        for (const conn of this.plantState.connections) {
          const isInternalConnection =
            (conn.fromComponentId === insideBarrelId && conn.toComponentId === outsideBarrelId) ||
            (conn.fromComponentId === outsideBarrelId && conn.toComponentId === insideBarrelId);

          if (isInternalConnection && conn.flowArea !== undefined) {
            const originalArea = conn.flowArea;
            conn.flowArea = Math.max(0.01, originalArea - fuelRodCrossSection);
            console.log(`[Construction] Adjusted barrel opening flow area: ${originalArea.toFixed(2)} - ${fuelRodCrossSection.toFixed(2)} = ${conn.flowArea.toFixed(2)} m²`);
          }
        }
      }
    }

    const fuelDesc = isPebbleBed
      ? `${container.pebbleCount ?? coreProperties.pebbleCount} pebbles`
      : `${actualFuelRodCount} fuel rods (${totalFuelRodVolume.toFixed(2)} m³)`;
    console.log(`[Construction] Added core to ${containerId}: ${fuelDesc}`);
    const bottom = levels > 1 ? readers.filter(r => r.level === 1).map(r => r.label) : [];
    return { success: true, ...(bottom.length ? { note: `${bottom.join(', ')} now reads only the bottom level of the core. That is where the coolant comes out if it flows down through the core; if it flows up, have it read the top level instead.` } : {}) };
  }
}

/** What a steam turbine's rated steam flow is worked out from: shaft power
 *  (W), design inlet and exhaust pressure (Pa), efficiency, bleed pressures. */
function turbineRatingInputs(component: Record<string, any>): Parameters<typeof ratedSteamFlowFor> | undefined {
  if (component.type === 'turbine-driven-pump') {
    const inletPressure = component.designInletPressure ?? component.inletFluid?.pressure;
    if (!(inletPressure > 0)) return undefined;
    // What the pump end takes from the shaft at its rated point (Q in m3/s of
    // water is ratedPumpFlow / 1000, so the density cancels)
    return [
      component.ratedPumpFlow * 9.81 * component.ratedHead / component.pumpEfficiency,
      inletPressure, component.outletFluid?.pressure ?? 1e5, component.turbineEfficiency,
    ];
  }
  if (component.type !== 'turbine-generator' || !(component.designInletPressure > 0)) return undefined;
  return [
    component.ratedPower / (component.generatorEfficiency ?? 0.98), component.designInletPressure,
    component.outletFluid?.pressure ?? 5000, component.efficiency,
    (component.extractionPorts ?? []).map((e: { pressure: number }) => e.pressure),
  ];
}

/** The fields of a building that decide its footprint. */
export interface BuildingGeometry {
  shape?: string;
  diameter?: number;
  width?: number;
  length?: number;
  position: { x: number; y: number };
}

/**
 * A building's footprint in plan, from the dimensions its shape uses: a
 * cylinder its diameter, a rectangle its width (x) and length (y), 40 m where
 * one is missing. This is the one reading of that convention - creation,
 * dialog edits, the wall ports and the containment check all go through it,
 * with the same shape test and defaults the simulation factory uses for the
 * volume, so none of them can disagree about where the walls are.
 */
export function buildingFootprint(building: Omit<BuildingGeometry, 'position'>): {
  shape: 'cylinder' | 'rectangle'; halfW: number; halfD: number; area: number;
} {
  if (building.shape === 'cylinder') {
    const r = (building.diameter || 40) / 2;
    return { shape: 'cylinder', halfW: r, halfD: r, area: Math.PI * r * r };
  }
  const width = building.width || 40;
  const length = building.length || 40;
  return { shape: 'rectangle', halfW: width / 2, halfD: length / 2, area: width * length };
}

/** Whether a plan point lies inside a building's footprint (the wall counts). */
export function insideBuildingFootprint(building: BuildingGeometry, x: number, y: number): boolean {
  const f = buildingFootprint(building);
  const dx = x - building.position.x;
  const dy = y - building.position.y;
  return f.shape === 'cylinder'
    ? (dx * dx) / (f.halfW * f.halfW) + (dy * dy) / (f.halfD * f.halfD) <= 1
    : Math.abs(dx) <= f.halfW && Math.abs(dy) <= f.halfD;
}

/**
 * Where a building's four wall ports sit relative to its centre: ON the wall
 * at each cardinal point. (A rectangle used to put all four at half its
 * LONGER side, which stood one pair out in the yard.)
 */
export function buildingWallPortPositions(
  id: string,
  building: Omit<BuildingGeometry, 'position'>
): Record<string, { x: number; y: number }> {
  const { halfW, halfD } = buildingFootprint(building);
  return {
    [`${id}-north`]: { x: 0, y: -halfD },
    [`${id}-south`]: { x: 0, y: halfD },
    [`${id}-east`]: { x: halfW, y: 0 },
    [`${id}-west`]: { x: -halfW, y: 0 },
  };
}
