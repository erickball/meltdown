// Shared dialog <-> model property mapping for plant components.
//
// This is the SINGLE read path used to prefill the edit dialog AND to audit
// that an edit actually landed in the model (see auditComponentEditSync's
// caller in main.ts). ConstructionManager.updateComponent is the write path;
// whenever a mapping or unit conversion is added there, the matching read
// must be added here, or the round-trip audit will (deliberately, loudly)
// flag the field as out of sync.
//
// Unit conventions: the model stores SI (Pa, K, W, m, fractions); dialogs use
// display units (bar, °C, MW, mm, %). All conversions live here and in
// updateComponent - nowhere else.

import { hxIsVertical as hxIsVerticalGeometry } from '../simulation/hx-bundles';
import { saturationPressure } from '../simulation/water-properties';
import type { IceCondenserComponent, StockLine } from '../types';
import { turbineExtractionSlots, extractionSlotField, extractionSlotPortId } from '../types';

/**
 * Components whose connection elevations are pinned to their port geometry.
 *
 * Pumps and valves are small fittings whose nozzles are physical features
 * of the component: a line attached to one can only attach AT the nozzle,
 * so the stored connection elevation always comes from the port (height/2
 * − port.y) rather than from user input or preset data. A free elevation
 * here lets the data claim, e.g., a 3 m attachment on a 0.2 m valve —
 * which both draws the connection line in midair and puts a phantom
 * gravity head across the fitting in the simulation.
 *
 * Tall components (tanks, vessels, heat exchangers) keep free elevations:
 * their ports are generic and a connection can genuinely enter anywhere
 * on the shell.
 */
export function hasPinnedPortElevations(component: Record<string, any>): boolean {
  return component.type === 'pump' || component.type === 'valve' || component.type === 'separator' || component.type === 'jetPump'
    || component.type === 'iceCondenser';
}

/**
 * Volume of a tank/pressurizer (type 'tank') as the simulation will see it:
 * an explicit stored volume wins (preset plants may carry one), otherwise the
 * drawn cylinder. Matches simulation/factory.ts's tank node creation exactly.
 */
export function tankVolume(component: Record<string, any>): number {
  return component.volume !== undefined
    ? component.volume
    : Math.PI * Math.pow((component.width ?? 0) / 2, 2) * (component.height ?? 0);
}

/**
 * Volume of a condenser as the simulation will see it (square footprint,
 * width² × height - matches simulation/factory.ts).
 */
export function condenserVolume(component: Record<string, any>): number {
  return (component.width ?? 0) * (component.width ?? 0) * (component.height ?? 0);
}

/**
 * Heat exchangers store their drawn box as width/height and encode
 * orientation by which is which (vertical: width = shell diameter,
 * height = shell length; horizontal: swapped). Newer components carry an
 * explicit orientation field; older ones fall back to the aspect-ratio
 * convention (taller than wide = vertical), which is ambiguous only for
 * squat shells.
 */
export function hxIsVertical(component: Record<string, any>): boolean {
  return hxIsVerticalGeometry(component);   // one rule, shared with the simulation
}

/**
 * Map a PlantComponent type to its dialog definition key.
 */
export function mapComponentTypeToDefinition(type: string, component?: Record<string, any>): string {
  // Special case: three kinds of controller
  if (type === 'controller' && component) {
    return component.controllerType === 'trip' ? 'trip-logic' : component.controllerType === 'pid' ? 'pid-controller' : 'scram-controller';
  }

  // Special case: vessel can be either pressurizer or core
  if (type === 'vessel' && component) {
    // If it has fuelRodCount or controlRodCount, it's a core
    if (component.fuelRodCount !== undefined || component.controlRodCount !== undefined) {
      return 'core';
    }
    return 'pressurizer';
  }

  // Special case: valve can be check-valve, relief-valve, or porv based on valveType
  if (type === 'valve' && component) {
    if (component.valveType === 'check') {
      return 'check-valve';
    }
    if (component.valveType === 'relief') {
      return 'relief-valve';
    }
    if (component.valveType === 'porv') {
      return 'porv';
    }
    // Otherwise it's a standard valve (gate, globe, ball, butterfly)
    return 'valve';
  }

  const mapping: Record<string, string> = {
    'tank': 'tank',
    'vessel': 'pressurizer',
    'reactorVessel': 'reactor-vessel',
    'pipe': 'pipe',
    'valve': 'valve',
    'check-valve': 'check-valve',
    'relief-valve': 'relief-valve',
    'porv': 'porv',
    'pump': 'pump',
    'heatExchanger': 'heat-exchanger',
    'condenser': 'condenser',
    'turbine-generator': 'turbine-generator',
    'turbine-driven-pump': 'turbine-driven-pump',
    'fuelAssembly': 'core',
    'controller': 'scram-controller',
    'switchyard': 'switchyard',
    'warehouse': 'warehouse',
    'building': 'building',
    'pool': 'pool',
    'iceCondenser': 'ice-condenser',
    'crossVessel': 'cross-vessel',
    'separator': 'separator',
    'jetPump': 'jet-pump'
  };
  return mapping[type] || type;
}

/**
 * The warehouse's equipment list, as the dialog's `stockLines` field carries
 * it: an array of { type, design?, count }. The dialog edits the very shape
 * the model stores, so there is no mapping table to drift - this normalizer
 * is only about rejecting garbage loudly and dropping empty rows.
 *
 * ConstructionManager (create AND updateComponent) writes through this, and
 * readComponentOption reads the stored array straight back, so
 * scripts/check-dialog-sync.ts proves the round trip.
 */
export function parseStockLines(value: unknown): StockLine[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      `[Warehouse] Stock lines must be an array of { type, design?, count }, got ` +
      `${JSON.stringify(value)}.`);
  }
  const lines: StockLine[] = [];
  for (const raw of value as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string') {
      throw new Error(
        `[Warehouse] Stock line ${JSON.stringify(raw)} has no component type. ` +
        `Every line is { type, design?, count }.`);
    }
    const count = Number(raw.count ?? 0);
    if (!Number.isFinite(count) || count < 0) {
      throw new Error(
        `[Warehouse] Stock line '${raw.type}' has a count of ${JSON.stringify(raw.count)}. ` +
        `A count is a non-negative number.`);
    }
    const design = typeof raw.design === 'string' && raw.design ? raw.design : undefined;
    // Two rows for the same part are one pile - the player edited a list, not
    // a ledger, and two lines of the same design would split its refunds.
    const existing = lines.find(l => l.type === raw.type && l.design === design);
    if (existing) existing.count += count;
    else lines.push(design
      ? { type: raw.type as StockLine['type'], design, count }
      : { type: raw.type as StockLine['type'], count });
  }
  return lines;
}

/**
 * Read the current value of a dialog option from a stored component,
 * handling property-name mapping and model-unit -> display-unit conversion.
 * Returns defaultValue when the component genuinely has no such property.
 */
export function readComponentOption(optionName: string, component: Record<string, any>, defaultValue: any): any {
  // Electrical supply fields, on every component that has them. Blank = not
  // wired (the model stores no field at all).
  if (optionName === 'powerSupply') return component.powerSupplyId ?? '';
  if (optionName === 'backupPowerSupply') return component.backupPowerSupplyId ?? '';
  // Stored as fractions, edited as %
  if (component.type === 'diesel-generator' && optionName === 'fuelLevel') {
    return (component.fuelFraction ?? 1) * 100;
  }
  if (component.type === 'battery' && optionName === 'initialCharge') {
    return (component.chargeFraction ?? 1) * 100;
  }

  // A building's compartments are stored as number arrays and edited as a
  // typed list, so they are formatted back the way they are parsed. Blank
  // when there are none, which is what an undivided building must show.
  if (component.type === 'building' && (optionName === 'floors' || optionName === 'floorThickness')) {
    const list = component[optionName] as number[] | undefined;
    return list && list.length ? list.join(', ') : '';
  }

  // A steel shell saved before there were rings has none
  if (component.type === 'building' && optionName === 'ringSpacing') return component.ringSpacing ?? 0;

  // Warehouse stock lives in a nested block; the dialog edits the same shape
  // the model stores, so the read is the stored value straight back.
  if (component.type === 'warehouse') {
    if (optionName === 'stockPipeMeters') return component.stock?.pipeMeters ?? 0;
    if (optionName === 'stockPipeSpec') return component.stock?.pipeSpec ?? '';
    if (optionName === 'stockLines') {
      const lines = component.stock?.components;
      if (lines !== undefined && !Array.isArray(lines)) {
        // The old type-keyed block. getStock() converts it the moment anything
        // touches the plant's stock, so seeing it here means the dialog was
        // opened on a plant nothing has read yet - and showing it as an empty
        // list would WIPE the yard on confirm.
        throw new Error(
          `[Warehouse] Stock block is still in the old type-keyed form ` +
          `(${JSON.stringify(lines)}). Read it through getStock() in ` +
          `src/game/stock.ts first, which migrates it to lines.`);
      }
      return lines ?? [];
    }
  }

  if (component.controllerType === 'trip' && component.trip && ['conditions', 'actions', 'delay'].includes(optionName)) {
    return component.trip[optionName] ?? defaultValue;
  }
  // Stored in m, edited in mm; absent = bare
  if (optionName === 'insulationThickness') return (component.insulationThickness ?? 0) * 1000;

  // PID controller fields live in the nested pid config with SI units
  if (component.controllerType === 'pid' && component.pid) {
    const pid = component.pid;
    const sKind = pid.sensor?.kind;
    const aKind = pid.actuator?.kind;
    // This panel edits ONE signal against ONE number. A controller whose
    // measurement or setpoint is an expression cannot be represented here,
    // so its fields read blank rather than NaN - and the panel must not
    // offer to overwrite what it cannot show. (The expression editor is the
    // piece that replaces this; until then, edit those in the preset.)
    const sp = typeof pid.setpoint === 'number' ? pid.setpoint : undefined;
    switch (optionName) {
      case 'sensorKind': return sKind;
      case 'sensorNode':
      case 'sensorConnection': return pid.sensor?.targetId ?? '';
      case 'setpointLevel': if (sKind === 'node-level') return sp; break;
      case 'setpointPressure': if (sKind === 'node-pressure') return sp === undefined ? undefined : sp / 1e5; break;
      case 'setpointTemperature': if (sKind === 'node-temperature') return sp === undefined ? undefined : sp - 273.15; break;
      case 'setpointFlow': if (sKind === 'connection-flow') return sp; break;
      case 'setpointPower': if (sKind === 'reactor-power') return sp === undefined ? undefined : sp * 100; break;
      case 'actuatorKind': return aKind;
      case 'actuatorValve':
      case 'actuatorPump':
      case 'actuatorTurbine':
      case 'actuatorHeaterNode': return pid.actuator?.targetId ?? '';
      case 'heaterCapacityMW':
        if (aKind === 'heater-power') return (pid.actuator?.max ?? 2e6) / 1e6;
        break;
      case 'invert': return !!pid.invert;
      case 'aggressiveness': return pid.aggressiveness ?? 1;
      case 'strokeTime': {
        const min = pid.actuator?.min ?? 0;
        const max = pid.actuator?.max ?? 1;
        const rl = pid.actuator?.rateLimit ?? 0.1;
        return Math.round((max - min) / Math.max(rl, 1e-12));
      }
      case 'powerLimitPct': return (pid.powerLimit ?? 1) * 100;
      case 'outputMinPct': return (pid.actuator?.min ?? 0) * 100;
      case 'outputMaxPct': return (pid.actuator?.max ?? 1) * 100;
    }
  }

  // --- Geometry that the model stores as drawn dimensions, not as the ---
  // --- quantity the dialog edits. These must come before the direct   ---
  // --- property match so stray same-named fields can't shadow them.   ---

  const isFueled = component.fuelRodCount !== undefined || component.controlRodCount !== undefined;

  if (component.type === 'tank' && !isFueled) {
    // Tanks/pressurizers: cylinder drawn as width (diameter) × height
    if (optionName === 'volume') return tankVolume(component);
    if (optionName === 'diameter') return component.width;
    // Radiant cavity surface: one nested block, SI in the model, mm in the
    // dialog for the two thicknesses/bores (same convention as everywhere
    // else here). Absent block reads as "off" with the dialog defaults, so
    // an ordinary tank round-trips unchanged.
    const rs = component.radiantSurface;
    switch (optionName) {
      case 'radiantSurface': return rs !== undefined;
      case 'radiantFaces': return rs?.facesComponentId ?? '';
      case 'radiantDiameter': if (rs) return rs.diameter; break;
      case 'radiantHeight': if (rs) return rs.height; break;
      case 'radiantEmissivity': if (rs) return rs.emissivity; break;
      case 'radiantFacingEmissivity': if (rs) return rs.facingEmissivity; break;
      case 'radiantThickness': if (rs) return rs.thickness * 1000; break;
      case 'radiantBore': if (rs) return (rs.hydraulicDiameter ?? rs.diameter) * 1000; break;
    }
    // Absent is off, whatever a new pressurizer starts with
    if (optionName === 'twoRegions') return component.twoRegions ?? false;
    if (optionName === 'traceHeating') return component.traceHeating ?? 0;
    // Pressurizer heaters: stored as capacity in W (what the simulation uses)
    if (optionName === 'heaterPower' && component.heaterCapacity !== undefined) {
      return component.heaterCapacity / 1e6; // W to MW
    }
  }

  if (component.turbineType === 'gas' && optionName === 'inletPressure') {
    return (component.designInletPressure ?? defaultValue * 1e5) / 1e5;
  }
  if (component.type === 'turbine-generator' && optionName === 'ratedGasFlow') {
    return component.ratedSteamFlow ?? defaultValue;
  }

  if (component.type === 'iceCondenser' && (optionName === 'iceMass' || optionName === 'iceTemperature')) {
    return iceCondenserProps(component as IceCondenserComponent)[optionName];
  }

  // The pressure a steam-driven pump is rated at, not the steam's now
  if (component.type === 'turbine-driven-pump' && optionName === 'inletPressure' && component.designInletPressure > 0) {
    return component.designInletPressure / 1e5; // Pa to bar
  }

  // A design that states no operating pressure has its shell's until it runs
  if (component.type === 'condenser' && optionName === 'operatingPressure' && component.operatingPressure === undefined
      && component.fluid?.pressure > 0) {
    return component.fluid.pressure / 1e5; // Pa to bar
  }

  if (component.type === 'condenser' && optionName === 'volume') {
    return condenserVolume(component);
  }

  if (component.type === 'heatExchanger') {
    // Orientation: explicit field, or encoded in which of width/height is
    // the shell diameter
    const vertical = hxIsVertical(component);
    if (optionName === 'orientation') return vertical ? 'vertical' : 'horizontal';
    if (optionName === 'shellDiameter') return vertical ? component.width : component.height;
    if (optionName === 'shellLength') return vertical ? component.height : component.width;
    // Pressure ratings are stored under *Rating names
    if (optionName === 'tubePressure' && component.tubePressureRating !== undefined) {
      return component.tubePressureRating;
    }
    if (optionName === 'shellPressure' && component.shellPressureRating !== undefined) {
      return component.shellPressureRating;
    }
  }

  if (component.type === 'vessel' && component.coreDiameter !== undefined) {
    // A core standing in a tank: its dialog is about the core
    if (optionName === 'diameter') return component.coreDiameter;
    if (optionName === 'height') return component.activeFuelHeight ?? component.coreHeight ?? component.height;
    if (optionName === 'enrichmentPct' && component.enrichment !== undefined) return component.enrichment * 100;
    if (optionName === 'plutoniumPct') return (component.plutonium ?? 0) * 100;
    if (optionName === 'uranium233Pct') return (component.uranium233 ?? 0) * 100;
    if (optionName === 'thoriumPct') return (component.thorium ?? 0) * 100;
  }

  if (component.type === 'valve') {
    // PORV initial state is a select (auto/open/closed) stored as controlMode,
    // NOT the numeric opening used by ordinary valves
    if (optionName === 'initialPosition' && component.valveType === 'porv') {
      return component.controlMode ?? 'auto';
    }
  }

  // The 'type' option (valve type, pump type) must NEVER fall through to the
  // direct property match: component.type is the component KIND ('valve',
  // 'pump'), not a dialog value
  if (optionName === 'type') {
    if (component.type === 'valve') {
      // Check valves keep valveType === 'check' (it selects their behavior
      // and dialog); the swing/lift/tilting-disc flavor lives in checkValveType
      return component.valveType === 'check'
        ? (component.checkValveType ?? defaultValue)
        : (component.valveType ?? defaultValue);
    }
    if (component.type === 'pump') return component.pumpType ?? defaultValue;
    return defaultValue;
  }

  if (component.type === 'pump' && optionName === 'emEfficiency') {
    return component.pumpType === 'electromagnetic' && component.efficiency !== undefined ? 100 * component.efficiency : defaultValue;
  }
  if (component.type === 'pump' && optionName === 'ratedRpm') {
    if (component.ratedRpm !== undefined) return component.ratedRpm;
    // Older plants stored the dialog's RPM as speed = rpm / 3600
    if (component.speed !== undefined) return component.speed * 3600;
    return defaultValue;
  }

  // Saves from before the tube count was stored where the simulation reads
  // it keep the visual count in tubeCount and the real one in realTubeCount
  // (hxMigrateTubeCount); this has to precede the direct property match
  if (optionName === 'tubeCount' && component.realTubeCount !== undefined) {
    return component.realTubeCount;
  }

  // Turbine extractions are stored as an extractionPorts array (Pa, sorted
  // by pressure descending); the dialog edits them as TURBINE_EXTRACTION_SLOTS
  // bar fields. Look up by slot id, not array index - the array order is
  // pressure order, and the slots need not be entered highest-first
  const extractionSlot = turbineExtractionSlots().find(s => optionName === extractionSlotField(s));
  if (extractionSlot !== undefined) {
    if (component.extractionPorts !== undefined || component.type === 'turbine-generator') {
      const port = (component.extractionPorts as { id: string; pressure: number }[] | undefined)
        ?.find(p => p.id === extractionSlotPortId(extractionSlot));
      return port ? port.pressure / 1e5 : 0; // Pa to bar, 0 = disabled
    }
  }

  // Direct property match with unit conversions for pressure values stored in Pa
  if (component[optionName] !== undefined) {
    const value = component[optionName];
    // Convert Pa to bar for pressure fields
    if (optionName === 'crackingPressure' || optionName === 'setpoint' ||
        optionName === 'designInletPressure') {
      return value / 1e5;  // Pa to bar
    }
    // Convert W to MW for power fields (turbine ratedPower, core thermalPower, condenser coolingCapacity stored in W)
    if (optionName === 'ratedPower' || optionName === 'thermalPower' || optionName === 'coolingCapacity' ||
        optionName === 'fuelPower') {
      return value / 1e6;  // W to MW
    }
    // Convert K to C for temperature fields stored in K
    if (optionName === 'coolingWaterTemp' || optionName === 'gasOutletTemperature') {
      return value - 273.15;  // K to C
    }
    // Convert Pa to bar for pressure fields
    if (optionName === 'operatingPressure') {
      return value / 1e5;  // Pa to bar
    }
    // Convert 0-1 to % for efficiency, valve, and blowdown fields
    if (optionName === 'turbineEfficiency' || optionName === 'generatorEfficiency' ||
        optionName === 'pumpEfficiency' || optionName === 'governorValve' || optionName === 'efficiency' ||
        optionName === 'blowdown' || optionName === 'degreeOfReaction') {
      return value * 100;  // 0-1 to %
    }
    // Convert m to mm for tube OD (stored in meters)
    if (optionName === 'tubeOD' || optionName === 'bottomPenetrationDiameter') {
      return value * 1000;  // m to mm
    }
    return value;
  }

  // Map option names to component properties
  const propertyMappings: Record<string, string[]> = {
    'name': ['label'],
    'initialPosition': ['opening'],
    'initialState': ['running'],
    'coolant': ['fluid.coolant'],
    'tubeCoolant': ['primaryFluid.coolant'],
    'shellCoolant': ['secondaryFluid.coolant'],
    'initialPressure': ['fluid.pressure'],
    'initialTemperature': ['fluid.temperature'],
    'initialPhase': ['fluid.phase'],
    'initialQuality': ['fluid.quality'],
    'initialLevel': ['fillLevel'],
    'ratedFlow': ['ratedFlow'],
    'ratedHead': ['ratedHead'],
    'volume': ['volume'],
    // Pipe endpoint mappings
    'startX': ['position.x'],
    'startY': ['position.y'],
    'endX': ['endPosition.x'],
    'endY': ['endPosition.y'],
    // Core-specific mappings
    'diameter': ['innerDiameter'],
    'controlRodBanks': ['controlRodCount'],
    'initialRodPosition': ['controlRodPosition'],
    // Controller setpoint mappings
    'connectedCore': ['connectedCoreId'],
    'connectedGenerator': ['connectedGeneratorId'],
    'highPower': ['setpoints.highPower'],
    'lowPower': ['setpoints.lowPower'],
    'highFuelTemp': ['setpoints.highFuelTemp'],
    'lowCoolantFlow': ['setpoints.lowCoolantFlow'],
    // Turbine-specific mappings
    'inletPressure': ['inletFluid.pressure'],
    'exhaustPressure': ['outletFluid.pressure'],
    // Building-specific mappings
    'buildingShape': ['shape'],
  };

  const mappings = propertyMappings[optionName];
  if (mappings) {
    for (const prop of mappings) {
      if (prop.includes('.')) {
        // Nested property like 'fluid.pressure'
        const parts = prop.split('.');
        let value = component;
        for (const part of parts) {
          value = value?.[part];
        }
        if (value !== undefined) {
          // Convert units if needed
          if (prop === 'fluid.pressure') return (value as unknown as number) / 1e5; // Pa to bar
          if (prop === 'fluid.temperature') return (value as unknown as number) - 273.15; // K to C
          if (prop === 'setpoints.highFuelTemp') return (value as unknown as number) * 100; // 0-1 to %
          if (prop === 'inletFluid.pressure') return (value as unknown as number) / 1e5; // Pa to bar
          if (prop === 'outletFluid.pressure') return (value as unknown as number) / 1e5; // Pa to bar
          return value;
        }
      } else if (component[prop] !== undefined) {
        // Handle special conversions
        if (prop === 'opening') return component[prop] * 100; // 0-1 to %
        if (prop === 'running') return component[prop] ? 'on' : 'off';
        if (prop === 'fillLevel') return component[prop] * 100; // 0-1 to %
        // Same convention everywhere: 0 = fully inserted, 1 = fully withdrawn
        if (prop === 'controlRodPosition') return component[prop] * 100;
        return component[prop];
      }
    }
  }

  return defaultValue;
}

/** What an ice condenser stores for what its dialog says (tonnes and Celsius there), with the cold air it starts in. */
export function iceCondenserFields(p: Record<string, any>): Pick<IceCondenserComponent,
  'outerDiameter' | 'bedWidth' | 'arc' | 'height' | 'bedHeight' | 'basketCount' | 'basketDiameter' | 'iceMass' |
  'iceTemperature' | 'inletDoorPressure' | 'outletDoorPressure' | 'fluid' | 'initialNcg'> {
  const T = p.iceTemperature + 273.15;
  return {
    outerDiameter: p.outerDiameter, bedWidth: p.bedWidth, arc: p.arc, height: p.height, bedHeight: p.bedHeight,
    basketCount: Math.round(p.basketCount), basketDiameter: p.basketDiameter, iceMass: p.iceMass * 1000,
    iceTemperature: T, inletDoorPressure: p.inletDoorPressure, outletDoorPressure: p.outletDoorPressure,
    // Air a little drier than ice would leave it
    fluid: { temperature: T, pressure: 0.8 * saturationPressure(T), phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.78, O2: 0.21, Ar: 0.009 },
  };
}

/** The other way: the dialog's figures for the ones whose units differ from what is stored. */
export function iceCondenserProps(c: IceCondenserComponent): Record<string, any> {
  return { ...c, iceMass: c.iceMass / 1000, iceTemperature: c.iceTemperature - 273.15 };
}
