/**
 * Cost Estimation Module
 *
 * Provides realistic installed cost estimates for power plant components.
 *
 * Cost methodology:
 * - Steel vessels/tanks: Material cost + fabrication + field installation
 * - Rotating equipment: Based on power/flow rating with material multipliers
 * - Heat exchangers: Based on heat transfer area and tube count
 * - Nuclear components: Premium for reactor-grade materials and QA
 *
 * All costs are in 2024 USD and represent overnight construction cost
 * (installed cost including labor, excluding financing costs).
 *
 * NQA-1 (Nuclear Quality Assurance) typically adds 200-400% to component costs
 * due to: documentation, inspection, certified materials, specialized labor,
 * and regulatory compliance. We use a 3x multiplier (NQA1_MULTIPLIER below),
 * which is a PLACEHOLDER pending a real breakdown of where the premium goes -
 * it is one number standing in for effects that differ a great deal between a
 * valve and a reactor vessel.
 *
 * Steel is priced from ONE base rate (STEEL_PLATE_PRICE) times the alloy's
 * relative price factor in materials.ts, so the component the user selects an
 * alloy for is priced by the same table that decides its wall thickness and
 * its creep life. See the note on STEEL_PLATE_PRICE.
 */

import { SEALING, sealingOf, type Sealing } from '../simulation/building-leakage';
import { exhaustDesign } from '../simulation/building-exhaust';
import { parseElevationList } from '../simulation/building-rooms';
import { RECOMBINER_SIZES, type RecombinerSize } from '../recombiner-geometry';
import { coreCylinder } from '../reactor-geometry';
import { designWallThickness, crossVesselWalls, type WallForm, buildingRings, buildingWalls, buildingSpecOf, type BuildingSpec, DEFAULT_BASEMAT_THICKNESS } from '../simulation/wall-sizing';
import { MATERIALS, resolveMaterial } from '../simulation/materials';

/** Price of a pressure boundary's alloy relative to the steel grade an
 *  estimator assumes for low-alloy steel (materials.ts costFactor). */
function alloyPriceFactor(material: string | undefined): number {
  return MATERIALS[resolveMaterial(material)].costFactor;
}

/**
 * The one steel price in this module: $/kg of plate or pipe in the grade that
 * materials.ts uses as its costFactor = 1 reference, SA-533 Grade B low-alloy
 * steel. Every other alloy is this times its `costFactor`
 * (alloyPriceFactor above), so stainless 304H comes out at $8/kg and Alloy
 * 800H at $30/kg - which is exactly what the comments on those entries in
 * materials.ts already claimed.
 *
 * This replaced a separate STEEL_PRICES table of absolute $/kg
 * (carbonSteel 2.5, lowAlloySteel 4.0, stainlessSteel 8.0). The two tables
 * disagreed about the same physical fact - the stainless-to-low-alloy ratio
 * was 1.6 here and 2.0 in materials.ts - and worse, the absolute base was
 * picked inconsistently per call site: a tank, a pipe and a plate building
 * multiplied the CARBON steel price by a factor defined relative to LOW-ALLOY
 * steel, so a default low-alloy component was priced at $2.50/kg while a
 * vessel or heat exchanger in the same material was priced at $4.00/kg.
 * Unifying on the low-alloy base raises the first group by 60% on material
 * (and so on fabrication and installation, which are multiples of it).
 *
 * There is deliberately no carbon-steel entry. SA-516 Gr 70 really is cheaper
 * than SA-533B - about $2.50/kg against $4.00 - but nothing in this module
 * prices a component as carbon steel INDEPENDENT of the alloy the user
 * selected; every former use of the carbon price was multiplied by an
 * alloy factor. Giving carbon steel a price without giving it a MATERIALS
 * entry would put it back in the position the old table was in: a grade the
 * cost model knows about and the wall-thickness and creep models do not. If a
 * non-code carbon grade is wanted, add it to MATERIALS (with its own
 * allowable stress and costFactor 0.625) and it will be priced here for free.
 */
const STEEL_PLATE_PRICE = 4.0;   // $/kg, SA-533 Grade B plate, 2024 USD

// Fabrication cost multipliers (vs raw material cost)
const FABRICATION_MULTIPLIERS = {
  simpleTank: 3.0,            // Basic cylindrical vessel
  pressureVessel: 5.0,        // ASME code vessel with heads
  reactorVessel: 8.0,         // Complex forging, cladding
  heatExchanger: 6.0,         // Tube bundle assembly
  piping: 4.0,                // Including fittings, supports
  pump: 1.0,                  // (base cost includes fabrication)
  valve: 1.0,                 // (base cost includes fabrication)
  turbine: 1.0,               // (base cost includes fabrication)
};

// Installation cost multipliers (vs equipment cost)
const INSTALLATION_MULTIPLIERS = {
  simpleTank: 0.5,            // Basic rigging and setting
  pressureVessel: 0.8,        // Complex rigging, alignment
  reactorVessel: 1.5,         // Specialized heavy lift, internals
  heatExchanger: 0.7,         // Tube bundle insertion
  piping: 1.2,                // Welding, supports, hangers
  pump: 0.6,                  // Foundation, alignment, piping
  valve: 0.3,                 // Inline installation
  turbine: 1.0,               // Foundation, alignment, auxiliary systems
  condenser: 0.6,             // Placement, circulating water piping
  electrical: 0.4,            // Generator connections
};

/**
 * NQA-1 multiplier for nuclear quality components: the total installed cost of
 * a safety-related component divided by the cost of the same component built
 * commercially. 3.0 is the low end of the 200-400% premium quoted in the
 * module header, and it is a PLACEHOLDER pending more detailed modelling -
 * one scalar cannot really stand for documentation, certified material
 * traceability, inspection hold points and qualified labour all at once, and
 * the real premium is nothing like the same for a check valve and a reactor
 * vessel. It was 5.0 here while the header said 3.0; they now agree.
 */
const NQA1_MULTIPLIER = 3.0;

// Steel density (kg/m³)
const STEEL_DENSITY = 7850;

/**
 * Calculate the mass of steel for a cylindrical pressure vessel
 */
function cylindricalVesselSteelMass(
  innerDiameter: number,    // m
  height: number,           // m
  wallThickness: number,    // m
  hasDomes: boolean = true  // hemispherical heads
): number {
  const R = innerDiameter / 2;
  const t = wallThickness;

  // Cylindrical shell: V = 2*π*R*t*h (approximation for thin shell)
  const shellVolume = 2 * Math.PI * R * t * height;

  // Hemispherical heads: V = 2*π*R²*t (for each head, thin shell)
  const headVolume = hasDomes ? 2 * (2 * Math.PI * R * R * t) : 0;

  // Add 10% for nozzles, reinforcement pads, flanges
  const totalVolume = (shellVolume + headVolume) * 1.10;

  return totalVolume * STEEL_DENSITY;
}

/**
 * Calculate the mass of steel for a pipe
 */
function pipeSteelMass(
  innerDiameter: number,    // m
  wallThickness: number,    // m
  length: number            // m
): number {
  const outerDiameter = innerDiameter + 2 * wallThickness;
  const innerArea = Math.PI * (innerDiameter / 2) ** 2;
  const outerArea = Math.PI * (outerDiameter / 2) ** 2;
  const crossSection = outerArea - innerArea;

  // Add 20% for elbows, tees, flanges (typical for complex routing)
  return crossSection * length * STEEL_DENSITY * 1.20;
}

/**
 * Steel mass of one metre of pipe, at the ASME wall its rating asks for.
 *
 * The build queue prices work by installed mass and anchors its whole rate
 * on this number for the yard's service-water line, so it has to be the
 * SAME arithmetic the cost estimate uses - hence this wrapper rather than a
 * second copy of the formula.
 */
export function pipeSteelMassPerMetre(diameter: number, pressureRating: number, nqa1 = false): number {
  const wall = calculateWallThickness(pressureRating, diameter, 'seamless', nqa1);
  return pipeSteelMass(diameter, wall, 1);
}

/**
 * Steel mass of a cylindrical shell at the ASME wall its rating asks for.
 * Same reason as above: one formula, two readers.
 */
export function vesselSteelMass(
  innerDiameter: number,
  height: number,
  pressureRating: number,
  hasDomes: boolean = true,
  nqa1 = false
): number {
  const wall = calculateWallThickness(pressureRating, innerDiameter, 'welded', nqa1);
  return cylindricalVesselSteelMass(innerDiameter, height, wall, hasDomes);
}

/**
 * The wall a rating asks for - the shared sizing the simulation heats and
 * bursts (wall-sizing.ts): Section III under NQA-1, Section VIII otherwise,
 * never below the handling minimum. A rating beyond what the code can size
 * prices as a wall as thick as the bore rather than throwing out of a cost
 * readout; the factory throws for real when the plant is built.
 */
function calculateWallThickness(
  pressureRating: number,   // bar
  innerDiameter: number,    // m
  form: WallForm,
  nqa1: boolean,
  material?: string
): number {
  try {
    return designWallThickness({ pressureBar: pressureRating, diameter: innerDiameter, measuredOn: 'inner', form, nqa1, material });
  } catch {
    return innerDiameter;
  }
}

export interface CostEstimate {
  materialCost: number;
  fabricationCost: number;
  installationCost: number;
  subtotal: number;
  nqa1Premium: number;
  total: number;
  breakdown: Record<string, number>;
}

/**
 * Estimate cost for a tank or simple pressure vessel
 */
export function estimateTankCost(props: {
  volume: number;           // m³
  height: number;           // m
  pressureRating: number;   // bar
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Derive radius from volume and height
  const radius = Math.sqrt(props.volume / (Math.PI * props.height));

  // Calculate wall thickness
  const wallThickness = calculateWallThickness(props.pressureRating, 2 * radius, 'welded', props.nqa1, props.material);

  // Steel mass
  const steelMass = cylindricalVesselSteelMass(
    radius * 2,
    props.height,
    wallThickness,
    true // has domes
  );

  // Material cost
  const materialCost = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);

  // Fabrication
  const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.pressureVessel;

  // Installation
  const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.pressureVessel;

  const subtotal = materialCost + fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      steelMass,
      wallThickness: wallThickness * 1000, // mm
    },
  };
}

/**
 * Estimate cost for a reactor vessel (much more expensive than simple tanks)
 */
export function estimateReactorVesselCost(props: {
  innerDiameter: number;    // m
  height: number;           // m
  pressureRating: number;   // bar
  barrelDiameter: number;   // m
  barrelThickness: number;  // m
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Reactor vessel wall thickness
  const wallThickness = calculateWallThickness(props.pressureRating, props.innerDiameter, 'welded', props.nqa1, props.material);

  // Vessel steel mass (including cladding at ~3mm SS)
  const vesselMass = cylindricalVesselSteelMass(
    props.innerDiameter,
    props.height,
    wallThickness,
    true
  );

  // Add 8mm stainless steel cladding mass
  const claddingMass = cylindricalVesselSteelMass(
    props.innerDiameter,
    props.height,
    0.008, // 8mm cladding
    true
  );

  // Core barrel mass
  const barrelMass = cylindricalVesselSteelMass(
    props.barrelDiameter,
    props.height * 0.8, // Barrel is typically 80% of vessel height
    props.barrelThickness,
    false // No domes on barrel
  );

  // Material costs (reactor grade steel is more expensive)
  const vesselMaterialCost = vesselMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);
  // Cladding and core barrel are stainless by construction, not by the user's
  // alloy selection (which governs the pressure boundary above), so they take
  // the stainless factor explicitly rather than props.material's.
  const stainlessPrice = STEEL_PLATE_PRICE * alloyPriceFactor('stainless-304');
  const claddingMaterialCost = claddingMass * stainlessPrice;
  const barrelMaterialCost = barrelMass * stainlessPrice;
  const materialCost = vesselMaterialCost + claddingMaterialCost + barrelMaterialCost;

  // Fabrication (complex forging, welding, cladding)
  const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.reactorVessel;

  // Installation (heavy lift, internals installation, inspection)
  const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.reactorVessel;

  const subtotal = materialCost + fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      vesselMass,
      claddingMass,
      barrelMass,
      wallThickness: wallThickness * 1000, // mm
    },
  };
}

/**
 * Estimate cost for piping
 */
export function estimatePipeCost(props: {
  diameter: number;         // m (inner)
  length: number;           // m
  pressureRating: number;   // bar
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // The wall the simulation builds (handling minimum included)
  const wallThickness = calculateWallThickness(props.pressureRating, props.diameter, 'seamless', props.nqa1, props.material);

  // Steel mass
  const steelMass = pipeSteelMass(props.diameter, wallThickness, props.length);

  // Material cost
  const materialCost = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);

  // Fabrication
  const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.piping;

  // Installation (welding, supports, insulation prep)
  const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.piping;

  const subtotal = materialCost + fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      steelMass,
      wallThickness: wallThickness * 1000, // mm
    },
  };
}

/**
 * Estimate cost for a pump based on flow and head ratings
 *
 * Pump costs scale roughly with hydraulic power (flow × head)
 * Base costs:
 * - Small pump (100 kg/s, 50m): ~$50,000
 * - Medium pump (1000 kg/s, 100m): ~$500,000
 * - Large RCP (5000 kg/s, 100m): ~$5,000,000
 */
export function estimatePumpCost(props: {
  ratedFlow: number;        // kg/s
  ratedHead: number;        // m
  pumpType: 'centrifugal' | 'positive' | 'compressor' | 'electromagnetic';
  onTurbineShaft?: boolean; // driven by a turbine: no motor to buy
  pressureRating?: number;  // bar - casing design pressure
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Hydraulic power in kW
  const hydraulicPower = (props.ratedFlow * 9.81 * props.ratedHead) / 1000;

  // Base cost scales with power^0.7 (economy of scale)
  // Calibrated: 100 kW pump ≈ $50,000 at the 150 bar reference casing class
  const baseCost = 5000 * Math.pow(hydraulicPower, 0.7);

  // Positive displacement pumps cost ~1.5x more
  const typeMultiplier = props.pumpType === 'positive' ? 1.5 : 1.0;

  // Casing pressure class: wall mass grows with design pressure (and is
  // priced in the casing alloy), but machining and internals keep a
  // low-pressure casing from becoming free
  const pressureMultiplier = 0.5 +
    0.5 * ((props.pressureRating ?? 150) / 150) * alloyPriceFactor(props.material);

  const equipmentCost = baseCost * typeMultiplier * pressureMultiplier;

  // Installation
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.pump;

  // Motor cost (roughly 30% of pump cost for large pumps)
  const motorCost = props.onTurbineShaft ? 0 : equipmentCost * 0.3;

  const subtotal = equipmentCost + installationCost + motorCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost,
    fabricationCost: motorCost, // Motor as "fabrication" for display
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      hydraulicPower,
      pressureMultiplier,
    },
  };
}

/**
 * Estimate cost for valves
 *
 * Valve costs depend heavily on size, type, and pressure class.
 * Base costs (for 300mm, 150 bar):
 * - Gate valve: ~$15,000
 * - Globe valve: ~$20,000
 * - Ball valve: ~$25,000
 * - Butterfly valve: ~$8,000
 * - Check valve: ~$12,000
 * - Relief/Safety valve: ~$30,000
 * - PORV: ~$50,000
 */
export function estimateValveCost(props: {
  diameter: number;         // m
  valveType: 'gate' | 'globe' | 'ball' | 'butterfly' | 'check' | 'relief' | 'porv' | 'blowout';
  pressureRating?: number;  // bar - body design pressure
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Base costs for 300mm valve
  const baseCosts: Record<string, number> = {
    'gate': 15000,
    'globe': 20000,
    'ball': 25000,
    'butterfly': 8000,
    'check': 12000,
    'swing': 12000,
    'lift': 14000,
    'tilting-disc': 15000,
    'relief': 30000,
    'porv': 50000,
    // A frangible plate in a frame, not a valve body. NOTE the diameter^2.5
    // scaling below is wrong for one: a panel's cost goes with its AREA. It
    // only matters if blowout panels become a buildable palette part - the
    // presets that use them today are not costed.
    'blowout': 4000,
  };

  const baseCost = baseCosts[props.valveType] || 15000;

  // Size scaling: cost ∝ diameter^2.5 (valve body volume plus trim complexity)
  const referenceSize = 0.3; // 300mm reference
  const sizeMultiplier = Math.pow(props.diameter / referenceSize, 2.5);

  // Pressure class: body wall mass grows with design pressure (priced in
  // the body alloy), with a machining/trim floor so low-pressure valves
  // don't become free
  const pressureMultiplier = 0.5 +
    0.5 * ((props.pressureRating ?? 150) / 150) * alloyPriceFactor(props.material);

  const equipmentCost = baseCost * sizeMultiplier * pressureMultiplier;

  // Installation
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.valve;

  const subtotal = equipmentCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost,
    fabricationCost: 0,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      sizeMultiplier,
      pressureMultiplier,
    },
  };
}

/**
 * Estimate cost for heat exchangers
 *
 * HX costs depend on heat transfer area, tube material, and design pressure.
 * Typical costs:
 * - Shell & tube (carbon steel): $500-1000 per m² of HT area
 * - PWR Steam Generator: $50-100M each
 */
export function estimateHeatExchangerCost(props: {
  shellDiameter: number;    // m
  shellLength: number;      // m
  tubeCount: number;
  tubeOD: number;           // mm
  tubeThickness: number;    // mm
  hxType: 'utube' | 'straight' | 'helical';
  shellPressure: number;    // bar
  tubePressure: number;     // bar
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Calculate heat transfer area
  const tubeOD_m = props.tubeOD / 1000;
  const tubeLength = props.hxType === 'utube' ? props.shellLength * 1.8 : props.shellLength;
  const htArea = Math.PI * tubeOD_m * tubeLength * props.tubeCount;

  // Shell mass
  const shellWallThickness = calculateWallThickness(props.shellPressure, props.shellDiameter, 'welded', props.nqa1, props.material);
  const shellMass = cylindricalVesselSteelMass(
    props.shellDiameter,
    props.shellLength,
    shellWallThickness,
    true
  );

  // Tube bundle mass
  const tubeID_m = tubeOD_m - 2 * (props.tubeThickness / 1000);
  const tubeVolume = Math.PI * ((tubeOD_m/2)**2 - (tubeID_m/2)**2) * tubeLength * props.tubeCount;
  const tubeMass = tubeVolume * STEEL_DENSITY;

  // Tube support plates (~10% of tube mass)
  const supportMass = tubeMass * 0.1;

  // Material costs
  const shellMaterialCost = shellMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);

  // Tubes in the alloy the simulation builds them from (one material per HX)
  const tubeMaterial = STEEL_PLATE_PRICE * alloyPriceFactor(props.material);
  const tubeMaterialCost = (tubeMass + supportMass) * tubeMaterial;

  const materialCost = shellMaterialCost + tubeMaterialCost;

  // Fabrication (tube bundle assembly is labor intensive)
  const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.heatExchanger;

  // Installation
  const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.heatExchanger;

  const subtotal = materialCost + fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      htArea,
      shellMass,
      tubeMass,
    },
  };
}

/**
 * Estimate cost for turbine-generator
 *
 * Turbine-generator sets are very expensive capital equipment.
 * Typical costs: $300-500 per kW for large steam turbines
 * A 1000 MW turbine-generator: ~$300-500M
 */
export function estimateTurbineGeneratorCost(props: {
  ratedPower: number;       // MW
  stages: number;
  nqa1: boolean;
}): CostEstimate {
  // Base cost: $350/kW for reference 1000 MW unit
  // Smaller units cost more per kW (economy of scale)
  const scaleFactor = Math.pow(props.ratedPower / 1000, -0.15); // Mild economy of scale
  const costPerKW = 350 * scaleFactor;

  const turbineCost = props.ratedPower * 1000 * costPerKW * 0.6; // 60% turbine
  const generatorCost = props.ratedPower * 1000 * costPerKW * 0.4; // 40% generator

  const equipmentCost = turbineCost + generatorCost;

  // Installation (foundation, alignment, aux systems)
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.turbine;

  // Electrical (generator leads, transformer, switchgear)
  const electricalCost = generatorCost * INSTALLATION_MULTIPLIERS.electrical;

  const subtotal = equipmentCost + installationCost + electricalCost;

  // Turbine-generators are NOT nuclear safety-related (balance of plant)
  // NQA-1 doesn't typically apply, but user can check if they want
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: turbineCost,
    fabricationCost: generatorCost,
    installationCost: installationCost + electricalCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      turbineCost,
      generatorCost,
      costPerKW,
    },
  };
}

/**
 * Estimate cost for turbine-driven pump (like RCIC or TDAFWP)
 */
export function estimateTurbineDrivenPumpCost(props: {
  ratedPumpFlow: number;    // kg/s
  ratedHead: number;        // m
  stages: number;
  pressureRating?: number;  // bar - pump casing design pressure
  nqa1: boolean;
  material?: string;
}): CostEstimate {
  // Small steam turbine cost
  const shaftPower = (props.ratedPumpFlow * 9.81 * props.ratedHead) / 1000 / 0.75; // kW (assuming 75% pump efficiency)

  // Small steam turbines: ~$1000/kW (much higher than large ones)
  const turbineCost = shaftPower * 1000;

  // Pump cost (same as regular pump, including the casing pressure class)
  const pressureMultiplier = 0.5 +
    0.5 * ((props.pressureRating ?? 150) / 150) * alloyPriceFactor(props.material);
  const pumpCost = 5000 * Math.pow(shaftPower, 0.7) * pressureMultiplier;

  const equipmentCost = turbineCost + pumpCost;

  // Installation
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.pump * 1.3; // More complex than motor-driven

  const subtotal = equipmentCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: turbineCost,
    fabricationCost: pumpCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      shaftPower,
    },
  };
}

/**
 * Estimate cost for condenser
 *
 * Condensers are large heat exchangers with many tubes.
 * Typical costs: $100-200 per kW of thermal capacity
 */
export function estimateCondenserCost(props: {
  volume: number;           // m³
  coolingCapacity: number;  // MW
  nqa1: boolean;
}): CostEstimate {
  // Cost based on cooling capacity
  // Reference: $150/kW for 2000 MW thermal condenser
  const costPerKW = 150;

  const equipmentCost = props.coolingCapacity * 1000 * costPerKW;

  // Installation (placement, CW piping, vacuum systems)
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.condenser;

  // Circulating water pumps (typically included in condenser system)
  // Roughly 2% of thermal capacity as CW pump cost
  const cwPumpCost = props.coolingCapacity * 1000 * 20; // $20/kW thermal

  const subtotal = equipmentCost + installationCost + cwPumpCost;

  // Condensers are balance of plant (not usually NQA-1)
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost,
    fabricationCost: cwPumpCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      costPerKW,
    },
  };
}

/**
 * Estimate cost for reactor core (fuel assemblies)
 *
 * Nuclear fuel is extremely expensive due to:
 * - Enriched uranium (LEU at 3-5%)
 * - Zircaloy cladding
 * - Complex assembly manufacturing
 * - Licensing and QA
 *
 * Typical initial core: $150-200M for a 1000 MWe plant
 * (This is fuel fabrication cost only, not uranium or enrichment)
 */
export function estimateCoreCost(props: {
  thermalPower: number;     // MWt
  fuelRodCount: number;
  height: number;           // m (active fuel height)
  diameter: number;         // m (core diameter)
  controlRodBanks?: number; // rod banks (drives total rod worth)
  nqa1: boolean;
}): CostEstimate {
  // Fuel fabrication cost scales with power
  // Reference: $50/kWt for initial core
  const fuelFabCost = props.thermalPower * 1000 * 50;

  // Control rod drive mechanisms: ~$200K each. Each bank is a set of
  // absorber rods covering a fixed fraction of the core, so drive count
  // scales with BOTH core size and bank count: one drive per ~16 assemblies
  // per bank (4 banks on a ~200-assembly PWR gives the familiar ~50 CRDMs;
  // 10 banks approaches a BWR's blade count and price - shutdown authority
  // is bought, not free).
  const assemblyCount = Math.ceil(props.fuelRodCount / 264); // 17x17 array minus some
  const banks = props.controlRodBanks ?? 4;
  const crdmCount = Math.max(banks, Math.ceil(assemblyCount / 16) * banks);
  const crdmCost = crdmCount * 200000;

  // Core support structures
  const coreSupportCost = 5000000 + props.thermalPower * 1000; // $5M base + $1/Wt

  const equipmentCost = fuelFabCost;
  const fabricationCost = crdmCost + coreSupportCost;

  // Installation (core loading is specialized and slow)
  const installationCost = fuelFabCost * 0.1; // 10% for loading operations

  const subtotal = equipmentCost + fabricationCost + installationCost;
  // The $50/kWt fuel-fabrication reference is a MARKET price for finished
  // nuclear fuel, already made under NQA-1 - so the NQA-1 premium applies only
  // to the plant-side scope (CRDMs, core support, loading), not to the fuel
  // itself. Applying the 5x multiplier to the whole subtotal double-counted
  // the premium on the dominant fuel term (a 3000 MWt core came out ~$913M vs
  // a realistic ~$280M).
  const nqa1Base = fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? nqa1Base * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      assemblyCount,
      crdmCount,
    },
  };
}

/**
 * Estimate cost for a controller cabinet
 *
 * Scram: reactor protection system I&C - redundant channels, logic cabinets,
 * power supplies, cabling.
 * PID: a single process-control loop - one sensor set, one cabinet, wiring
 * to its actuator (no channel redundancy).
 */
export function estimateControllerCost(props: {
  controllerType: 'scram' | 'pid' | 'trip';
  nqa1: boolean;
}): CostEstimate {
  // RPS needs 4 redundant channels, what starts a safety system two divisions; a process control loop needs one
  const channelCost = 500000; // Per redundant channel
  const numChannels = props.controllerType === 'scram' ? 4 : props.controllerType === 'trip' ? 2 : 1;

  // Logic cabinets
  const cabinetCost = 200000;

  // Sensors per channel (temperature, pressure, flow, neutron flux)
  const sensorCost = numChannels * 4 * 50000; // 4 sensor types per channel

  const equipmentCost = channelCost * numChannels + cabinetCost + sensorCost;

  // Installation (cabling, testing, commissioning)
  const installationCost = equipmentCost * 0.5;

  const subtotal = equipmentCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost,
    fabricationCost: 0,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      numChannels,
    },
  };
}

/**
 * Estimate cost for a warehouse: a pre-engineered metal building on a slab.
 *
 * The PARTS inside it are not priced here - they are already priced when the
 * player places them, and pricing them twice would make a stocked yard look
 * like the most expensive thing on the site. This is the shed, the apron and
 * the racking only.
 */
/**
 * Electrical distribution equipment, installed. Order-of-magnitude industry
 * figures: medium-voltage switchgear ~$60k a cubicle, power transformers
 * ~$25k/MVA plus a fixed ~$150k, a breaker cubicle ~$40k, emergency diesels
 * ~$800/kW installed, stationary lead-acid batteries ~$600/kWh with racks
 * and charger. Wires are free (the player's ask): cable is not priced.
 */
export function estimateElectricalEquipmentCost(
  componentType: string, props: Record<string, any>, nqa1: boolean
): CostEstimate {
  let equipment: number;
  let label: string;
  switch (componentType) {
    case 'bus': {
      const mv = (props.voltage ?? 4160) > 1000;
      equipment = (mv ? 60000 : 25000) * 4;
      label = mv ? 'Metal-clad switchgear (4 cubicles)' : 'Motor control centre';
      break;
    }
    case 'transformer':
      equipment = 150000 + 25000 * (props.ratingMVA ?? 10);
      label = 'Power transformer';
      break;
    case 'breaker':
      equipment = 40000;
      label = 'Breaker cubicle';
      break;
    case 'diesel-generator':
      equipment = 800 * (props.ratingKW ?? 4000);
      label = 'Diesel generator set, fuel storage';
      break;
    case 'battery':
      equipment = 600 * (props.capacityKWh ?? 250) + 300 * (props.chargerKW ?? 50);
      label = 'Battery, racks and charger';
      break;
    default:
      throw new Error(`[Cost] estimateElectricalEquipmentCost: '${componentType}' is not electrical equipment`);
  }
  const installationCost = equipment * 0.35;
  const subtotal = equipment + installationCost;
  const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;
  return {
    materialCost: equipment,
    fabricationCost: 0,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: { [label]: equipment, 'Installation': installationCost },
  };
}

export function estimateWarehouseCost(props: {
  width: number;   // m
  depth: number;   // m
  nqa1: boolean;
}): CostEstimate {
  const area = Math.max(1, props.width) * Math.max(1, props.depth);   // m2

  // Pre-engineered steel building, erected: ~$900/m2 of floor
  const shellCost = 900 * area;
  // Reinforced slab + apron, ~$350/m2 over 1.5x the building footprint
  const slabCost = 350 * area * 1.5;
  // Pipe racking, shelving, a jib crane
  const fitOutCost = 260 * area + 90000;

  const materialCost = shellCost * 0.55 + slabCost * 0.6 + fitOutCost * 0.7;
  const fabricationCost = shellCost * 0.2 + fitOutCost * 0.15;
  const installationCost = shellCost * 0.25 + slabCost * 0.4 + fitOutCost * 0.15;
  const subtotal = materialCost + fabricationCost + installationCost;
  // A warehouse is never safety-related, but the option exists on every
  // component, so honour it rather than special-casing it away
  const nqa1Premium = props.nqa1 ? subtotal * 0.4 : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      'Pre-engineered building': shellCost,
      'Slab and apron': slabCost,
      'Racking and handling': fitOutCost,
      ...(nqa1Premium > 0 ? { 'NQA-1 premium': nqa1Premium } : {}),
    },
  };
}

/**
 * Estimate cost for a switchyard
 *
 * Major components:
 * - Main power transformer (MPT): Steps up generator voltage to transmission voltage
 * - Startup/auxiliary transformer (SAT): Provides power from grid during startup
 * - Circuit breakers: High-voltage SF6 or oil-filled breakers
 * - Bus bars: Rigid aluminum or steel conductors
 * - Disconnect switches: Visible break isolation
 * - Surge arresters and protective relays
 * - Control building and SCADA systems
 *
 * Cost varies significantly based on:
 * - Transformer rating (scales with generator output)
 * - Number of transmission lines (more lines = more breakers, more land)
 * - Reliability class (affects redundancy and equipment quality)
 */
export function estimateSwitchyardCost(props: {
  transformerRating: number;  // MW
  offsiteLines: number;       // 1-4
  reliabilityClass: 'standard' | 'enhanced' | 'highly-reliable';
  nqa1: boolean;
}): CostEstimate {
  // Main Power Transformer cost (scales with MVA rating)
  // Typical large power transformers: $1-3M per 100 MVA
  const mptCostPerMVA = 15000; // $/MVA
  // Assume power factor ~0.9, so MVA = MW / 0.9
  const mvaRating = props.transformerRating / 0.9;
  const mptCost = mptCostPerMVA * mvaRating;

  // Startup/Auxiliary Transformer (typically 10-20% of main capacity)
  const satCost = mptCost * 0.15;

  // High-voltage circuit breakers (~$500K-1M each at 345kV)
  const breakerCostEach = 750000;
  // Need 2 breakers per line (utility side, plant side) plus bus tie breakers
  const numBreakers = props.offsiteLines * 2 + 2;
  const breakerCost = breakerCostEach * numBreakers;

  // Disconnect switches (~$50K each)
  const disconnectCostEach = 50000;
  const numDisconnects = numBreakers * 2; // 2 per breaker
  const disconnectCost = disconnectCostEach * numDisconnects;

  // Bus work and structures ($2-5M depending on configuration)
  const busBaseCost = 2000000;
  const busCost = busBaseCost * (1 + props.offsiteLines * 0.3);

  // Protection and control systems
  const protectionCost = 500000 * props.offsiteLines;

  // Control building
  const controlBuildingCost = 1500000;

  // Reliability multipliers
  const reliabilityMultiplier = {
    'standard': 1.0,
    'enhanced': 1.3,         // Better surge protection, redundant relays
    'highly-reliable': 1.6,  // Full redundancy, premium equipment
  }[props.reliabilityClass];

  const equipmentCost = (
    mptCost + satCost + breakerCost + disconnectCost +
    busCost + protectionCost + controlBuildingCost
  ) * reliabilityMultiplier;

  // Site work, foundations, grounding grid
  const civilCost = equipmentCost * 0.25;

  // Installation and commissioning
  const installationCost = equipmentCost * INSTALLATION_MULTIPLIERS.electrical;

  const subtotal = equipmentCost + civilCost + installationCost;

  // Switchyards are typically not NQA-1, but user can override
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost: equipmentCost + civilCost,
    fabricationCost: 0,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      mptCost: Math.round(mptCost),
      satCost: Math.round(satCost),
      breakerCost: Math.round(breakerCost),
      numBreakers,
    },
  };
}

/**
 * Building / containment cost, from the quantities its walls are sized to
 * (wall-sizing.ts buildingWalls) rather than from a pressure multiplier:
 *
 * - Steel, by the form it is built in:
 *     plate - priced exactly as the plate of a welded pressure vessel (raw
 *             plate x material factor, ASME fabrication, rigging/erection),
 *             so a solid-steel containment costs what a vessel of that
 *             steel would.
 *     rebar - Grade 60 bar at ~$1/kg plus ~$1.5/kg to cut, bend, place and
 *             splice it (US commercial rates; the nuclear premium is the
 *             NQA-1 factor below).
 * - Concrete in the walls and dome/roof: formwork, placement and curing,
 *   ~$1,000/m3 installed (reinforcement priced separately above).
 * - Basemat: concrete under the footprint, as thick as the design says. It is not sized by the
 *   rating here (it is set by the building's weight and seismic loads).
 * - Penetrations (equipment hatch, airlocks, piping): scale with the
 *   square root of the free volume.
 * - NQA-1: the same quality-assurance factor every other component carries.
 *
 * The rating enters only through the walls it sizes - more pressure means
 * more steel and concrete, nothing else.
 */
const REBAR_PRICE = 1.0;          // $/kg, Grade 60 bar delivered
const REBAR_PLACING = 1.5;        // $/kg to cut, bend, place and splice
const CONCRETE_WALL_COST = 1000;  // $/m3, walls and dome, installed, rebar excluded
const CONCRETE_BASEMAT_COST = 750;  // $/m3
const BLOWOUT_PANEL_COST = 5000;  // $/m2 of framed panel, installed - a guess
// Exhaust, all guesses: $25/cfm of fan and ductwork, $75/cfm of filter housings
const EXHAUST_FAN_COST = 53_000, EXHAUST_FILTER_COST = 159_000;  // $ per m3/s
const STACK_COST = 5000;          // $/m

/** Rooms in a building, its floors a stored list or as the dialog has them typed. */
const roomCount = (floors: number[] | string | undefined): number =>
  (Array.isArray(floors) ? floors : parseElevationList(floors)).length + 1;

export function estimateBuildingCost(props: {
  spec: BuildingSpec;
  pressureRating: number;   // bar
  basematThickness?: number; // m
  nqa1: boolean;
  sealing: Sealing;
  ventArea: number;         // m2, all rooms' blowout panels
  exhaust?: { flow: number; filtered: boolean; stackHeight: number };
}): CostEstimate {
  const { spec } = props;
  const walls = buildingWalls(spec, props.pressureRating);
  const steelMass = (walls.steelVolume + (buildingRings(spec, walls)?.volume ?? 0)) * STEEL_DENSITY;

  const plate = spec.steelForm === 'plate';
  let steelMaterial: number, steelFabrication: number, steelInstallation: number;
  if (plate) {
    steelMaterial = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(spec.material);
    steelFabrication = steelMaterial * FABRICATION_MULTIPLIERS.pressureVessel;
    steelInstallation = (steelMaterial + steelFabrication) * INSTALLATION_MULTIPLIERS.pressureVessel;
  } else {
    steelMaterial = steelMass * REBAR_PRICE;
    steelFabrication = 0;
    steelInstallation = steelMass * REBAR_PLACING;
  }

  const concreteCost = walls.concreteVolume * CONCRETE_WALL_COST;
  const footprint = spec.shape === 'rectangle'
    ? (spec.width ?? 40) * (spec.length ?? 40)
    : Math.PI * ((spec.diameter ?? 40) / 2) ** 2;
  const basematCost = footprint * (props.basematThickness ?? DEFAULT_BASEMAT_THICKNESS) * CONCRETE_BASEMAT_COST;
  const volume = footprint * spec.height;
  const penetrationCost = 5_000_000 * Math.sqrt(volume / 10000);

  // Sealing it, by the square metre of wall and roof. A wall that is itself
  // welded plate through and through needs no liner.
  const seal = SEALING[props.sealing];
  const envelope = walls.wallArea + walls.roofArea;
  const sealingCost = envelope * (seal.cost + (plate && spec.steelFraction === 1 ? 0 : seal.liner));
  const ventCost = props.ventArea * BLOWOUT_PANEL_COST;
  const x = props.exhaust;
  const exhaustCost = x ? x.flow * (EXHAUST_FAN_COST + (x.filtered ? EXHAUST_FILTER_COST : 0)) + x.stackHeight * STACK_COST : 0;

  const materialCost = steelMaterial;
  const fabricationCost = steelFabrication;
  const installationCost = steelInstallation + concreteCost + basematCost + penetrationCost + sealingCost + ventCost + exhaustCost;
  const subtotal = materialCost + fabricationCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      steelMass: Math.round(steelMass),
      steelCost: Math.round(steelMaterial + steelFabrication + steelInstallation),
      concreteVolume: Math.round(walls.concreteVolume),
      concreteCost: Math.round(concreteCost),
      basematCost: Math.round(basematCost),
      penetrationCost: Math.round(penetrationCost),
      sealingCost: Math.round(sealingCost),
      ...(ventCost > 0 ? { blowoutPanelCost: Math.round(ventCost) } : {}),
      ...(exhaustCost > 0 ? { exhaustCost: Math.round(exhaustCost) } : {}),
      wallThickness: walls.wall * 1000, // mm
      roofThickness: walls.roof * 1000, // mm
    },
  };
}

/**
 * Spent-fuel pool: a reinforced-concrete basin with a welded stainless liner
 * and high-density storage racks. Priced by the things that actually scale
 * it - the wetted liner/concrete area, the hole it stands in, and the number
 * of storage cells - not as a pressure vessel, which it is not.
 */
export function estimateSpentFuelPoolCost(props: {
  side: number;             // m
  depth: number;            // m
  wallThickness: number;    // m
  coverThickness?: number;  // m
  assemblyCount: number;
  nqa1: boolean;
}): CostEstimate {
  const surfaceArea = 4 * props.side * props.depth + props.side * props.side; // walls + floor
  // 6 mm stainless liner, seam-welded over a leak-chase channel system
  const linerMass = surfaceArea * 0.006 * 7850; // kg
  const steelCost = linerMass * 22;             // $/kg installed
  const concreteVolume = surfaceArea * props.wallThickness + props.side * props.side * (props.coverThickness ?? 0);
  const concreteCost = concreteVolume * 1.308 * 800; // $/yd3, heavily reinforced
  const excavationCost = props.side * props.side * props.depth * 250; // $/m3 of hole
  // High-density borated-steel storage cells, one per assembly
  const rackCost = props.assemblyCount * 12000;

  const materialCost = steelCost + concreteCost + excavationCost + rackCost;
  const installationCost = materialCost * INSTALLATION_MULTIPLIERS.simpleTank;
  const subtotal = materialCost + installationCost;
  const nqa1Premium = props.nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

  return {
    materialCost,
    fabricationCost: 0,
    installationCost,
    subtotal,
    nqa1Premium,
    total: subtotal + nqa1Premium,
    breakdown: {
      linerCost: Math.round(steelCost),
      concreteCost: Math.round(concreteCost),
      excavationCost: Math.round(excavationCost),
      rackCost: Math.round(rackCost),
    },
  };
}

/**
 * Format a dollar amount for display
 */
export function formatCost(amount: number): string {
  if (amount >= 1e9) {
    return `$${(amount / 1e9).toFixed(2)}B`;
  } else if (amount >= 1e6) {
    return `$${(amount / 1e6).toFixed(2)}M`;
  } else if (amount >= 1e3) {
    return `$${(amount / 1e3).toFixed(0)}K`;
  } else {
    return `$${amount.toFixed(0)}`;
  }
}

/**
 * Estimate cost for any component type
 */
export function estimateComponentCost(
  componentType: string,
  props: Record<string, any>
): CostEstimate {
  const nqa1 = props.nqa1 ?? false;

  switch (componentType) {
    case 'tank':
    case 'pressurizer':
      return estimateTankCost({
        volume: props.volume || 10,
        height: props.height || 4,
        pressureRating: props.pressureRating || 200,
        nqa1,
        material: props.material,
      });

    case 'reactor-vessel':
      return estimateReactorVesselCost({
        innerDiameter: props.innerDiameter || 4.4,
        height: props.height || 12,
        pressureRating: props.pressureRating || 175,
        barrelDiameter: props.barrelDiameter || 3.4,
        barrelThickness: props.barrelThickness || 0.05,
        nqa1,
        material: props.material,
      });

    case 'pipe':
      return estimatePipeCost({
        diameter: props.diameter || 0.5,
        length: props.length || 10,
        pressureRating: props.pressureRating || 155,
        nqa1,
        material: props.material,
      });

    case 'pump':
      return estimatePumpCost({
        ratedFlow: props.ratedFlow || 1000,
        ratedHead: props.ratedHead || 100,
        pumpType: props.type || 'centrifugal',
        onTurbineShaft: props.type === 'compressor' && !!props.shaftTurbineId,
        pressureRating: props.pressureRating,
        nqa1,
        material: props.material,
      });

    case 'valve':
    case 'check-valve':
    case 'relief-valve':
    case 'porv':
      return estimateValveCost({
        diameter: props.diameter || 0.3,
        valveType: props.type || props.valveType || 'gate',
        pressureRating: props.pressureRating,
        nqa1,
        material: props.material,
      });

    case 'heat-exchanger':
      return estimateHeatExchangerCost({
        shellDiameter: props.shellDiameter || 2.5,
        shellLength: props.shellLength || 8,
        tubeCount: props.tubeCount || 3000,
        tubeOD: props.tubeOD || 19,
        tubeThickness: props.tubeThickness || 1.2,
        hxType: props.hxType || 'utube',
        shellPressure: props.shellPressure || 60,
        tubePressure: props.tubePressure || 150,
        nqa1,
        material: props.material,
      });

    case 'turbine-generator':
      // Expects ratedPower in MW
      return estimateTurbineGeneratorCost({
        ratedPower: props.ratedPower || 1000,
        stages: props.stages || 3,
        nqa1,
      });

    case 'turbine-driven-pump':
      return estimateTurbineDrivenPumpCost({
        ratedPumpFlow: props.ratedPumpFlow || 50,
        ratedHead: props.ratedHead || 500,
        stages: props.stages || 1,
        pressureRating: props.pressureRating,
        nqa1,
        material: props.material,
      });

    case 'condenser':
      // Expects coolingCapacity in MW
      return estimateCondenserCost({
        volume: props.volume || 100,
        coolingCapacity: props.coolingCapacity || 2000,
        nqa1,
      });

    case 'core':
      return estimateCoreCost({
        thermalPower: props.thermalPower || 3000,
        fuelRodCount: parseInt(String(props.fuelRodCount ?? '').replace(/,/g, '')) || 50000,
        height: props.height || 3.66,
        diameter: props.diameter || 3.2,
        // controlRodBanks from the dialog; controlRodCount from stored components
        controlRodBanks: props.controlRodBanks ?? props.controlRodCount ?? 4,
        nqa1,
      });

    case 'scram-controller':
      return estimateControllerCost({
        controllerType: 'scram',
        nqa1,
      });

    case 'trip-logic':
      return estimateControllerCost({ controllerType: 'trip', nqa1 });

    case 'pid-controller':
      return estimateControllerCost({
        controllerType: 'pid',
        nqa1,
      });

    case 'warehouse':
      return estimateWarehouseCost({
        width: props.width || 6,
        depth: props.depth || 4,
        nqa1,
      });

    case 'switchyard':
      return estimateSwitchyardCost({
        transformerRating: props.transformerRating || 1200,
        offsiteLines: props.offsiteLines || 2,
        reliabilityClass: props.reliabilityClass || 'standard',
        nqa1,
      });

    case 'bus':
    case 'transformer':
    case 'breaker':
    case 'diesel-generator':
    case 'battery':
      return estimateElectricalEquipmentCost(componentType, props, nqa1);

    case 'building': {
      // Calculate volume based on shape
      return estimateBuildingCost({
        spec: buildingSpecOf({ ...props, height: props.height || 25 }),
        pressureRating: props.pressureRating ?? 4,
        basematThickness: props.basematThickness,
        nqa1,
        sealing: sealingOf(props),
        ventArea: (props.ventArea ?? 0) * roomCount(props.floors),
        exhaust: exhaustDesign(props),
      });
    }

    case 'pool':
      return estimateSpentFuelPoolCost({
        side: props.side || 12,
        depth: props.depth || 12,
        wallThickness: props.wallThickness || 1.5,
        coverThickness: props.coverThickness ?? 0,
        assemblyCount: props.assemblyCount || 800,
        nqa1,
      });

    case 'recombiner': {
      // A guess: a sheet-metal box with its supports, and platinum or palladium
      // on the sheets in proportion to what it removes. No maker publishes a price.
      const units = Math.round(props.units), capacity = units * RECOMBINER_SIZES[props.size as RecombinerSize].capacity;
      const housings = units * 10000, catalyst = capacity * 30000;
      const materialCost = housings + catalyst, installationCost = units * 8000;
      const subtotal = materialCost + installationCost;
      const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;
      return {
        materialCost, fabricationCost: 0, installationCost, subtotal, nqa1Premium,
        total: subtotal + nqa1Premium,
        breakdown: { 'Housings and supports': housings, 'Catalyst': catalyst, 'Installation': installationCost },
      };
    }

    case 'ice-condenser': {
      // Baskets of steel mesh with their frames, insulated walls and doors round
      // them, and the ice made and packed on site. Rough: nobody has priced a
      // new one since the 1970s.
      const baskets = props.basketCount * Math.PI * props.basketDiameter * props.bedHeight;
      const steelMass = 3 * baskets * 0.0015 * STEEL_DENSITY;
      const walls = Math.PI * (2 * props.outerDiameter - 2 * props.bedWidth) * props.arc / 360 * props.height;
      const steel = steelMass * STEEL_PLATE_PRICE, panels = walls * 1500, ice = props.iceMass * 1000 * 0.5;
      const materialCost = steel + panels + ice;
      const fabricationCost = steel * FABRICATION_MULTIPLIERS.simpleTank;
      const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.simpleTank;
      const subtotal = materialCost + fabricationCost + installationCost;
      const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;
      return {
        materialCost, fabricationCost, installationCost, subtotal, nqa1Premium,
        total: subtotal + nqa1Premium,
        breakdown: { 'Baskets and frames': steel, 'Insulated walls and doors': panels, 'Ice': ice },
      };
    }

    case 'jet-pump': {
      // Shop-made like a separator: twice the shells' steel for nozzles, beams and brackets
      const wall = designWallThickness({
        pressureBar: props.pressureRating, diameter: props.outletDiameter, measuredOn: 'inner', form: 'welded',
        nqa1: props.nqa1 ?? true, material: props.material, label: props.label ?? 'jet pump',
      });
      const steelMass = 2 * props.units * Math.PI * props.outletDiameter * wall * props.height * STEEL_DENSITY;
      const materialCost = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);
      const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.reactorVessel;
      const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.pressureVessel;
      const subtotal = materialCost + fabricationCost + installationCost;
      const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;
      return {
        materialCost, fabricationCost, installationCost, subtotal, nqa1Premium,
        total: subtotal + nqa1Premium,
        breakdown: { 'Nozzles, throats and diffusers': subtotal },
      };
    }

    case 'separator': {
      // Barrels, vanes and rings, all shop work: twice the bare tubes' steel
      const wall = designWallThickness({
        pressureBar: props.pressureRating, diameter: props.barrelDiameter, measuredOn: 'inner', form: 'seamless',
        nqa1: props.nqa1 ?? true, material: props.material, label: props.label ?? 'separator',
      });
      const steelMass = 2 * props.units * Math.PI * props.barrelDiameter * wall * props.height * STEEL_DENSITY;
      const materialCost = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);
      const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.reactorVessel;
      const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.pressureVessel;
      const subtotal = materialCost + fabricationCost + installationCost;
      const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

      return {
        materialCost, fabricationCost, installationCost, subtotal, nqa1Premium,
        total: subtotal + nqa1Premium,
        breakdown: {
          'Barrels and vanes': materialCost,
          'Fabrication': fabricationCost,
          'Installation': installationCost,
          ...(nqa1 ? { 'NQA-1 premium': nqa1Premium } : {}),
        },
      };
    }

    case 'cross-vessel': {
      // Cross-vessel is a structural extension of the parent vessel
      // Cost includes both outer shell and inner hot leg pipe
      const outerDiam = props.outerDiameter || 1.0;
      const innerDiam = props.innerDiameter || 0.5;
      const cvLength = props.length || 3.0;
      const pressureRating = props.pressureRating || 150;

      // The walls the cross-vessel is built with (wall-sizing.ts)
      const { outerWallThickness, innerWallThickness } =
        crossVesselWalls(pressureRating, outerDiam, innerDiam, props.nqa1 ?? true, props.material);

      // Outer shell steel mass (cylindrical shell)
      const outerShellVolume = Math.PI * outerDiam * outerWallThickness * cvLength;
      // Inner pipe steel mass
      const innerPipeVolume = Math.PI * innerDiam * innerWallThickness * cvLength;
      // Add end forgings/flanges (~20% of shell)
      const totalSteelVolume = (outerShellVolume + innerPipeVolume) * 1.2;
      const steelMass = totalSteelVolume * STEEL_DENSITY;

      // Use low-alloy steel for reactor-grade pressure boundary
      const materialCost = steelMass * STEEL_PLATE_PRICE * alloyPriceFactor(props.material);
      const fabricationCost = materialCost * FABRICATION_MULTIPLIERS.reactorVessel;
      const installationCost = (materialCost + fabricationCost) * INSTALLATION_MULTIPLIERS.pressureVessel;
      const subtotal = materialCost + fabricationCost + installationCost;
      const nqa1Premium = nqa1 ? subtotal * (NQA1_MULTIPLIER - 1) : 0;

      return {
        materialCost,
        fabricationCost,
        installationCost,
        subtotal,
        nqa1Premium,
        total: subtotal + nqa1Premium,
        breakdown: {
          'Outer shell steel': materialCost * (outerShellVolume / totalSteelVolume) * 1.2,
          'Inner pipe steel': materialCost * (innerPipeVolume / totalSteelVolume) * 1.2,
          'Forgings/flanges': materialCost * 0.2,
          'Fabrication': fabricationCost,
          'Installation': installationCost,
          ...(nqa1 ? { 'NQA-1 premium': nqa1Premium } : {}),
        },
      };
    }

    default:
      // Unknown component type - return zero cost
      return {
        materialCost: 0,
        fabricationCost: 0,
        installationCost: 0,
        subtotal: 0,
        nqa1Premium: 0,
        total: 0,
        breakdown: {},
      };
  }
}

/**
 * Price a stored PlantComponent (as found in PlantState.components), handling
 * the stored-unit -> estimator-unit conversions (Watts -> MW, HX geometry,
 * tube OD m -> mm). This is the single pricing entry point used by both the
 * construction cost panel and the career-mode economy.
 * Returns null for components that are priced as part of their parent
 * (core barrels are included in the reactor vessel estimate).
 */
export function estimatePlantComponentCost(
  component: Record<string, any>
): CostEstimate | null {
  let costType: string = component.type;

  if (component.type === 'tank') {
    const label = (component.label || '').toLowerCase();
    costType = label.includes('pressurizer') ? 'pressurizer' : 'tank';
  } else if (component.type === 'vessel') {
    if (component.fuelRodCount !== undefined || component.controlRodCount !== undefined) {
      costType = 'core';
    } else {
      costType = 'pressurizer';
    }
  } else if (component.type === 'reactorVessel') {
    costType = 'reactor-vessel';
  } else if (component.type === 'heatExchanger') {
    costType = 'heat-exchanger';
  } else if (component.type === 'valve') {
    if (component.valveType === 'check') costType = 'check-valve';
    else if (component.valveType === 'relief') costType = 'relief-valve';
    else if (component.valveType === 'porv') costType = 'porv';
  } else if (component.type === 'controller') {
    costType = component.controllerType === 'trip' ? 'trip-logic' : component.controllerType === 'pid' ? 'pid-controller' : 'scram-controller';
  } else if (component.type === 'crossVessel') {
    costType = 'cross-vessel';
  } else if (component.type === 'coreBarrel') {
    // Barrel steel is part of the reactor vessel estimate, but a fueled
    // barrel carries the core itself (fuel assemblies, control rods,
    // internals) - price that with the core estimator.
    if (component.actualFuelRodCount || component.fuelForm === 'pebbles') {
      return estimateComponentCost('core', {
        thermalPower: (component.thermalPower ?? 3000e6) / 1e6,
        fuelRodCount: String(component.actualFuelRodCount ?? 50000),
        height: component.activeFuelHeight ?? 3.66,
        diameter: component.coreDiameter ?? component.innerDiameter ?? 3.2,
        controlRodBanks: component.controlRodCount ?? 4,
        nqa1: component.nqa1 ?? true,
      });
    }
    return null; // unfueled barrel: included in the reactor vessel estimate
  }

  // Stored components use SI units; the estimators expect MW / mm in places
  const costProps: Record<string, any> = { ...component };
  if (costType === 'turbine-generator') {
    costProps.ratedPower = costProps.ratedPower / 1e6;
  }
  if (costType === 'core') {
    // (a core standing in a tank, or on its own)
    const core = coreCylinder(component);
    Object.assign(costProps, {
      thermalPower: (component.thermalPower ?? 3000e6) / 1e6,
      fuelRodCount: String(component.actualFuelRodCount ?? 50000),
      height: core.activeHeight, diameter: core.diameter,
    });
  }
  if (costType === 'tank' || costType === 'pressurizer') {
    // Tanks store drawn geometry, not volume - derive the cylinder volume the
    // estimator expects (an explicit stored volume from a preset wins)
    costProps.volume = component.volume ??
      Math.PI * Math.pow((component.width ?? 0) / 2, 2) * (component.height ?? 0);
    if (component.heaterCapacity !== undefined) {
      costProps.heaterPower = component.heaterCapacity / 1e6; // W to MW
    }
  }
  if (costType === 'condenser') {
    costProps.coolingCapacity = costProps.coolingCapacity / 1e6;
    // Square footprint: V = width² × height (condensers never store volume)
    costProps.volume = (component.width ?? 0) * (component.width ?? 0) * (component.height ?? 0);
  }
  if (costType === 'heat-exchanger') {
    // Orientation: explicit field on newer components, aspect ratio on older
    // ones (matches hxIsVertical in component-properties.ts)
    const isHorizontal = component.orientation !== undefined
      ? component.orientation === 'horizontal'
      : (component.height ?? 0) < (component.width ?? 0);
    costProps.shellDiameter = isHorizontal ? component.height : component.width;
    costProps.shellLength = isHorizontal ? component.width : component.height;
    if (component.tubeOD) {
      costProps.tubeOD = component.tubeOD * 1000;
    }
    // realTubeCount: saves from before tubeCount held the real count
    const tubeCount = component.realTubeCount ?? component.tubeCount;
    if (tubeCount) {
      costProps.tubeCount = tubeCount;
    }
    costProps.shellPressure = component.shellPressureRating || component.pressureRating || 60;
    costProps.tubePressure = component.tubePressureRating || 150;
  }

  return estimateComponentCost(costType, costProps);
}

/**
 * Calculate total plant construction cost from all components
 */
export function calculateTotalPlantCost(
  components: Map<string, Record<string, any>>,
  _componentDefinitions: Record<string, { type: string; properties: Record<string, any> }>
): { total: number; breakdown: Map<string, CostEstimate> } {
  const breakdown = new Map<string, CostEstimate>();
  let total = 0;

  for (const [id, component] of components) {
    // Map component type to definition key
    const defKey = mapComponentTypeToDefinition(component.type, component);
    const estimate = estimateComponentCost(defKey, component);
    breakdown.set(id, estimate);
    total += estimate.total;
  }

  return { total, breakdown };
}

/**
 * Map component type from PlantComponent to cost estimation key
 */
export function mapComponentTypeToDefinition(type: string, component?: Record<string, any>): string {
  // Special case: controller can be scram or pid
  if (type === 'controller' && component) {
    return component.controllerType === 'trip' ? 'trip-logic' : component.controllerType === 'pid' ? 'pid-controller' : 'scram-controller';
  }

  // Special case: vessel can be either pressurizer or core
  if (type === 'vessel' && component) {
    if (component.fuelRodCount !== undefined || component.controlRodCount !== undefined) {
      return 'core';
    }
    return 'pressurizer';
  }

  // Special case: valve types
  if (type === 'valve' && component) {
    if (component.valveType === 'check') return 'check-valve';
    if (component.valveType === 'relief') return 'relief-valve';
    if (component.valveType === 'porv') return 'porv';
    return 'valve';
  }

  const mapping: Record<string, string> = {
    'tank': 'tank',
    'vessel': 'pressurizer',
    'reactorVessel': 'reactor-vessel',
    'pipe': 'pipe',
    'pump': 'pump',
    'heatExchanger': 'heat-exchanger',
    'condenser': 'condenser',
    'turbine-generator': 'turbine-generator',
    'turbine-driven-pump': 'turbine-driven-pump',
    'fuelAssembly': 'core',
    'pool': 'pool',
    'iceCondenser': 'ice-condenser',
    'jetPump': 'jet-pump',
    'coreBarrel': 'core', // Core barrel is part of reactor vessel cost
    'controller': 'scram-controller',
  };

  return mapping[type] || type;
}
