import type { TripLogicState } from './trip-logic';
import type { ScenarioEvent } from './scenario-types';
import type { FlowNodeRates } from './rk45-solver';
import type { Stuff, Vessel } from './two-region';
import type { TerrainModel } from './terrain';
import type { SurfaceWaterState } from './operators/surface-water';
/**
 * Simulation State Types
 *
 * The simulation uses a node-based approach where the plant is discretized
 * into thermal nodes (solid materials) and flow nodes (fluid volumes).
 * These are connected via heat transfer and flow connections.
 */

import type { GasComposition } from './gas-properties';
import type { FpMoles } from './fission-products';
import type { LatticeParams } from './lattice';
import type { StructuralMaterial } from './materials';
import type { FuelKey } from './fuels';
import type { SolidMaterial, FuelGap } from './solid-properties';
import type { TrisoKernel } from './triso';
import type { FrictionPassage } from './pipe-friction';

/**
 * A named temperature-dependent property model for a solid thermal node:
 * graphite (which has its own module, two grades and its own oxidation data)
 * or any of the SolidMaterials. Used for both cp(T) and k(T), because every
 * material that has one has the other.
 */
export type SpecificHeatModel = 'graphite' | SolidMaterial;

// ============================================================================
// Fluid Properties
// ============================================================================

export interface FluidState {
  // CONSERVED QUANTITIES (primary state variables)
  mass: number;           // kg - total fluid mass in this node
  internalEnergy: number; // J - total internal energy in this node

  /** Which liquid it is, with its vapour (coolant.ts). Absent: water. */
  coolant?: string;

  // DERIVED QUANTITIES (computed from mass, energy, and volume)
  temperature: number;    // K
  pressure: number;       // Pa - total pressure (steam + NCG partial pressures)
  phase: 'liquid' | 'vapor' | 'two-phase';
  /**
   * NON-LIQUID mass fraction (0-1): vapour plus solid. Above the triple point
   * there is no solid, so this is the ordinary vapour quality and `1 - quality`
   * is the liquid fraction whose volume sets a level - which is how every
   * consumer here reads it.
   *
   * Below the triple point the condensate is ICE and it rides with the gas as
   * an aerosol (no level, no stratification, a draw takes the mixture), so a
   * frost node reports quality = 1 with the solid in `iceFraction`. The true
   * vapour fraction is always `quality - iceFraction`.
   */
  quality: number;
  /**
   * Solid (ice) mass fraction of the water, 0 for every state at or above the
   * triple point. Always <= quality. Set by the fluid-state constraint from
   * the water properties' sub-triple branch; see docs/ice-vapor-region.md.
   */
  iceFraction?: number;

  // NON-CONDENSIBLE GASES (optional)
  // When present, total pressure = steam partial pressure + NCG partial pressure
  // Steam partial pressure is computed from steam tables as before
  // NCG partial pressure = n_ncg * R * T / V_vapor (Dalton's law)
  ncg?: GasComposition;   // mol - moles of each NCG species in this node
  /**
   * The vapour space, m³: the room the liquid leaves the steam and the gas
   * (mixture-properties.ts `vapourSpace`). Written by the fluid-state
   * constraint from the solved state and by createFluidState at build; every
   * gas partial pressure, gas density and bar<->mole conversion reads it
   * through `nodeGasVolume`, which recomputes it for a node that has not
   * been solved yet.
   */
  gasVolume?: number;
}

// ============================================================================
// Thermal Nodes - Solid materials that conduct heat
// ============================================================================

export interface ThermalNode {
  id: string;
  label: string;                    // Human-readable name

  // Thermal state
  temperature: number;              // K

  // Material properties
  mass: number;                     // kg
  // As-built mass, recorded when relocation can move mass between nodes
  // (fuel/clad -> corium). Lets neutronics and displays reason about the
  // relocated fraction without new integrated state.
  initialMass?: number;             // kg
  /** As-built mass of what was built HERE, where rubble has since come down from
   *  the cell above or gone to the one below and taken its part of initialMass
   *  along (operators/rod-collapse.ts). */
  builtMass?: number;
  specificHeat: number;             // J/kg-K (used when specificHeatModel is absent)
  /**
   * Named temperature-dependent specific-heat model. When set, it replaces
   * the constant `specificHeat` in nodeHeatCapacity.
   *
   * 'graphite' is graphite.ts's Butland & Maddison correlation; everything
   * else is a SolidMaterial from solid-properties.ts. Nearly every solid in
   * the plant wants one of these: graphite's cp runs 710 -> 2020 J/kg-K
   * between cold and 2000 K, UO2's 235 -> 330, and carbon steel's 440 -> 760
   * with a 5000 J/kg-K spike at its ferrite-to-austenite transition. A
   * constant misstates the thermal inertia of the node by a factor that is
   * the whole reason the node exists.
   *
   * `specificHeat` stays as the fallback for consumers that do not know about
   * the model (serialization round-trips, display code), and the factory sets
   * it to the model's value at the node's build temperature so the two agree
   * where the plant starts.
   */
  specificHeatModel?: SpecificHeatModel;
  /**
   * W/m-K at the node's build temperature. This is the DECLARED conductivity:
   * the factory evaluates `conductivityModel` at the starting temperature to
   * fill it, and the build-time conductances are derived from it.
   *
   * Conduction at run time goes through a connection's conductance, not
   * through this field - so the paths that are genuinely live in temperature
   * are the ones that carry their own block on the ThermalConnection
   * (`packedBed`, `graphiteConduction`, `rodConduction`). Those are the paths
   * where k(T) changes the answer: a fuel pin, a pebble bed, a reflector.
   */
  thermalConductivity: number;      // W/m-K
  /**
   * Which material's k(T) this node is made of. Declarative: it names the
   * correlation `thermalConductivity` above was evaluated from, so a reader
   * (and a check script) can tell a sourced number from a typed-in one, and
   * so anything that rebuilds a conductance can re-evaluate it.
   */
  conductivityModel?: SpecificHeatModel;

  // Geometry (for conduction calculations)
  characteristicLength: number;     // m - typical dimension for conduction
  surfaceArea: number;              // m² - for convection to fluid

  // Heat sources
  heatGeneration: number;           // W - internal heat generation (fission, decay)
  /**
   * Fraction of the reactor's TOTAL thermal power deposited here by gammas
   * escaping the fuel (see simulation/gamma-deposition.ts). Set by the
   * factory on the ex-core shells - reflector, core barrel, vessel wall -
   * and read by the rate operator, which takes the same total back off the
   * fuel node so power is split, not created.
   *
   * Absent on everything else, including the fuel itself.
   */
  gammaShare?: number;

  // Limits for damage modeling
  maxTemperature: number;           // K - failure/damage threshold

  // Corium pools: the flow node this pool sits in (set by the factory).
  // For the in-vessel pool that is the reactor vessel; for the ex-vessel
  // debris bed it is the containment building. CoriumRelocationRateOperator
  // and McciRateOperator use it for mass-scaled quench, lower-head heat
  // transfer, and gas release targeting.
  associatedVesselNode?: string;

  /**
   * This node is ice in baskets, which melts at its face while its bulk is
   * still cold (operators/ice-bed.ts): W/m2-K from the face to the bulk.
   * Needs initialMass. Its meltingPoint stays unset: that one smears a lump's
   * melting over its own temperature.
   */
  ice?: {
    faceConductance: number;
    /** kg of meltwater on its baskets, on its way down. */
    film: number;
    /** The ice it runs down onto; off the lowest it falls to the floor. */
    below?: string;
  };

  /** This node is the catalyst of hydrogen recombiners worth this many large
   *  ones: what burns on it heats it, and it draws the room's gas up past
   *  itself (operators/recombiner.ts). */
  recombiner?: { capacity: number };

  // Relocation (fuel and clad nodes that can melt and slump): the melt node
  // this node candles into once it is partly molten
  // (CoriumRelocationRateOperator). A core in a vessel relocates into its
  // `-corium` pool; spent-fuel racks straight onto the pool floor.
  relocatesTo?: string;

  // Fuel nodes only: every melt node this fuel's oxide can end up in, and the
  // flow node that location outgasses into (the fuel's own coolant node when
  // absent). Decay heat and fission-product release are shared over the fuel
  // node and these locations by fuel-oxide mass.
  meltLocations?: Array<{ nodeId: string; releaseTo?: string }>;

  // Corium composition bookkeeping (corium/debris nodes only). The node's
  // total mass is the integrated state; these break it down so chemistry
  // and decay-heat weighting stay physical:
  //   metal:    unoxidized metal (kg) carried in with the melt - Zr from
  //             unreacted cladding, Fe from melted vessel steel. MCCI gas
  //             (H2O/CO2 from concrete) oxidizes it to H2/CO.
  //   slagMass: oxides (kg) that were never fuel: decomposed concrete
  //             stirred in by MCCI, and rust on steel that melted. Carries no fission products or decay heat.
  // Fuel-oxide content is DERIVED: mass - metal - slag (never integrated
  // separately, so the breakdown cannot drift from the total).
  metal?: { zr: number; fe: number };
  slagMass?: number;

  /**
   * Spilled liquid fuel lying on a floor (fuel-pool nodes only).
   *
   * The node's own `mass` is the fuel inventory and its `temperature` is the
   * pool temperature, so this record holds only what a POOL needs beyond a
   * lump of liquid: how far it has spread, and what it is spreading over.
   * `associatedVesselNode` names the flow node whose gas space the pool
   * sits in, exactly as it does for a corium pool.
   *
   * `area` is INTEGRATED STATE (dPoolArea), not a derived quantity - a pool
   * spreads at a finite viscous rate and its footprint depends on the whole
   * history of the spill, not just on how much fuel is present now. It also
   * never retracts: a burning pool thins, it does not un-wet the floor.
   */
  fuelPool?: {
    /** Which liquid. Keyed, not embedded - see FuelKey. */
    fuel: FuelKey;
    /** Wetted footprint (m2). Integrated; see above. */
    area: number;
    /**
     * Floor area this pool can reach (m2) - the compartment's floor, or a
     * curbed area around the equipment. Geometry, set by the factory.
     */
    floorArea: number;
    /**
     * Depth of liquid the floor's surface texture holds back (m).
     *
     * A property of the FLOOR, not the fuel: diesel wets concrete, so there
     * is no surface-tension equilibrium thickness to stop it, and what
     * actually arrests a spreading spill is liquid caught in the roughness
     * where it can no longer flow. Bare float-finished concrete is ~0.5-1 mm.
     */
    floorRoughness: number;
  };

  /**
   * A solid combustible - cable insulation, a jacket, anything that
   * decomposes rather than pooling.
   *
   * The node's `mass` is the polymer inventory and `surfaceArea` is what
   * burns, so this record carries only the identity of the material;
   * `associatedVesselNode` names the gas space it burns into, as for a pool.
   * There is no area state because a solid does not spread - it burns where
   * it is, which is the whole difference from `fuelPool`.
   *
   * The mass here must be the POLYMER only. A cable's copper is not fuel and
   * does not pyrolyse; model it as its own thermal node if its heat capacity
   * matters.
   */
  combustible?: {
    /** Which material. Must be a fuel with pyrolysis kinetics. */
    fuel: FuelKey;
    /**
     * As-installed polymer mass (kg), so the consumed fraction is known.
     *
     * The burning area is taken as `surfaceArea` times the fraction of mass
     * remaining: a tray half consumed presents half the surface. Without it a
     * lumped first-order rate has to drive the LAST gram at the same absolute
     * rate as the first hundred kilograms, which it can only do by running the
     * node to ~1200 K - so this is what keeps the tail of a cable fire
     * physical. See the operator header for which geometry it suits.
     */
    initialMass: number;
  };

  // Melting (apparent-heat-capacity method): near meltingPoint the node's
  // effective heat capacity carries a smooth latent-heat bump, so its
  // temperature plateaus while it melts. Melt fraction is DERIVED from
  // temperature (see meltFraction in rate-operators) - no integrated state.
  meltingPoint?: number;            // K
  latentHeatFusion?: number;        // J/kg

  // Fission-product inventory for release modeling (fuel nodes only).
  // Moles remaining IN the fuel, per class (fission-products.ts: the noble gas
  // and the eight aerosol classes of gas-properties.ts), released by grain
  // diffusion into the associated coolant node's NCG.
  fissionProducts?: {
    inventory: FpMoles;             // mol remaining, per class
    initial?: FpMoles;              // mol at startup (release fractions are measured against it)
    /** How far grain diffusion has got: the dimensionless D*t/a^2 of the
     *  caesium class, which every other class scales off (fission-products.ts).
     *  Starts at BOOTH_GAP, not at zero. */
    booth?: number;
    associatedCoolantNode: string;  // FlowNode ID receiving releases
    coolingAge?: number;            // s out of the reactor at t = 0; unset = this plant's core
    // TRISO coated-particle fuel only (see triso.ts). Present = the
    // inventory sits behind SiC: only failed particles release.
    //   trisoDefectFraction  as-manufactured failed fraction (0-1)
    //   trisoDamage          consumed particle life, integral dt/t_med(T);
    //                        the failed fraction is DERIVED from it
    //   trisoKernel          UO2 or UCO; sets how fast that life is consumed
    trisoDefectFraction?: number;
    trisoKernel?: TrisoKernel;
    trisoDamage?: number;
  };

  /** The fuel of a core of rods: the bundle as built, and how much of the time
   *  its rods can stand at temperature is used up, 1 being when half are down
   *  (operators/rod-collapse.ts). Areas m2, lengths m, volumes m3. */
  rodBundle?: {
    coreId: string; cladNodeId: string; flowNodeId: string;
    /** In a core of several cells (core-rods.ts): the end of this one's ids, the
     *  fuel node of the cell under it, and how much of it still stands. The rest
     *  is undefined for a core in one piece. */
    cell?: { suffix: string; below?: string; standing: number; fuelBuilt: number; cladBuilt: number };
    bottom: number; height: number;
    coreArea: number;
    /** Between the rods, and round the outside of a core with no baffle. */
    freeArea: number; bypassArea: number;
    hydraulicDiameter: number; roughness: number;
    fuelVolume: number; cladVolume: number;
    damage: number;
    /** What the cladding has to hold in (operators/rod-burst.ts): the gas in the
     *  rods at 620 K (Pa), the part of them burst, the part that swelled first,
     *  and how much of the core's gas and volatiles burst rods have yet to let out. */
    rodDiameter: number; cladThickness: number;
    pinPressure: number; burst: number; ballooned: number; gapOwed: number;
  };

  /** The plate a core of rods stands on (operators/core-plate.ts): `load` is the
   *  kg it was built to carry, `creep` how much of its life is used up. */
  corePlate?: { fuelNodeId: string; load: number; creep: number; failed: boolean };
  /** What held this up has gone, and it is falling into what it relocatesTo. */
  unsupported?: true;

  // Cladding oxidation state (only for cladding nodes)
  // Zr + 2H₂O → ZrO₂ + 2H₂ (exothermic: 586 kJ/mol Zr)
  // Tracks oxidation progress and H₂ generation
  oxidation?: {
    oxidizedFraction: number;       // 0-1 - fraction of cladding that has oxidized
    totalZrMass: number;            // kg - total Zr mass available for oxidation
    associatedCoolantNode: string;  // FlowNode ID where H₂ is released
  };

  /** Steel nodes: kg of the as-built metal turned to oxide through each face,
   *  by the id of the convection connection that face has
   *  (operators/steel-oxidation.ts). Absent until the first step. */
  steelOxidized?: Record<string, number>;

  /**
   * Graphite oxidation state (graphite nodes: pebble matrix, reflector).
   *
   *   C + O2  -> CO/CO2   exothermic - an air ingress is a FIRE
   *   C + H2O -> CO + H2  endothermic - a steam ingress is slow gasification
   *   C + CO2 -> 2 CO     endothermic
   *
   * Burn-off is the integrated state; the internal surface area and
   * porosity are DERIVED from it (random pore model), so structure cannot
   * drift from the mass that has actually been consumed.
   */
  graphiteOxidation?: {
    burnoff: number;                // 0-1 - fraction of original carbon consumed
    initialCarbonMass: number;      // kg - as-built graphite mass
    grade: 'NBG-18' | 'A3-3';       // which grade's kinetics and structure
    externalArea: number;           // m² - geometric surface exposed to gas
    characteristicLength: number;   // m - V/A_ext of the piece (pebble or block)
    associatedGasNode: string;      // FlowNode ID supplying oxidant, receiving products
    /**
     * Node mass (kg) at which externalArea and initialCarbonMass apply, for
     * a node made of loose pieces that can leave or arrive (a pebble bed
     * draining through a broken chute, the heap it lands in). Both scale
     * with mass/fullMass, and burn-off stays a per-piece fraction. Absent =
     * the node's pieces never move.
     */
    fullMass?: number;
    /**
     * Pebble beds only: burn-off per axial layer (bottom first), so the
     * pebbles that actually burned - and the fuel they expose - can be told
     * apart from the bed's mean. Distribution only: the total stays the
     * lumped rate. See the burn-front notes in graphite-oxidation.ts.
     */
    layers?: {
      burnoff: number[];            // 0-1 per layer, integrated (dLayerBurnoff)
      shellFraction: number;        // carbon share of a pebble's fuel-free shell
      bedHeight: number;            // m, as built
      bedBottomElevation: number;   // m, absolute
      bedArea: number;              // m2, bed cross-section
      pebbleDiameter: number;       // m
    };
  };

  /**
   * Pebble-bed matrix nodes only (the first cell's, in a nodalized core: one
   * bed has one of these): what PebbleSpillRateOperator needs to let
   * pebbles drain out of the bed through a break at or below its bottom.
   * The physical picture is the defuel (discharge) chute: it runs from the
   * bottom of the bed through every boundary below it, so a break in any of
   * them low enough to sever it is an open orifice under the bed.
   */
  pebbleBed?: {
    coreId: string;                 // the component the bed belongs to
    /** The bed's matrix and kernel nodes, one pair per cell. */
    cells: Array<{ matrixNodeId: string; fuelNodeId: string }>;
    pebbleDiameter: number;         // m
    bulkDensity: number;            // kg/m³ of packed bed (pebbles + voids)
    bedBottomElevation: number;     // m, absolute
    bedHeight: number;              // m, as built (the bed shortens as it drains)
    /** Flow nodes a break in which can let pebbles out: the bed's own
     *  coolant node, then its defuel chutes - or, with none, each
     *  enclosing vessel outward. */
    boundaryNodeIds: string[];
    /** Those of them that are defuel chutes (pebble-chute.ts): pebbles come
     *  out of a hole in one no faster than its bore passes them. */
    chuteNodeIds: string[];
    /** Where spilled pebbles pile up, one heap per region a break can open
     *  into (keyed by that region's flow node). Each heap is a cone divided
     *  into nested shells, innermost FIRST (see pebble-spill.ts). */
    heaps: Array<{
      regionNodeId: string;
      shells: Array<{ matrixNodeId: string; fuelNodeId: string }>;
    }>;
  };

  /**
   * One shell of a spilled-pebble heap (the shell's matrix node): a nested
   * cone of loose pebbles on the floor of `regionNodeId`. Heat leaves a shell
   * by conduction to the shell outside it, and the outermost shell by
   * convection and radiation to the region's fluid - plus, for every shell,
   * the buoyant gas flow through the pile itself. The innermost shell is
   * therefore free to run far hotter than the surface, which is the whole
   * reason the heap is nodalized.
   */
  pebbleHeap?: {
    regionNodeId: string;
    fuelNodeId: string;             // this shell's kernel node
    sourceMatrixNodeId: string;     // the bed these pebbles came from
    /** 0 = innermost. The outermost shell (shellIndex === shellCount-1) is
     *  the one that sees the room. */
    shellIndex: number;
    shellCount: number;
  };
}

// ============================================================================
// Flow Nodes - Fluid volumes that exchange mass and energy
// ============================================================================

/**
 * The water's state along a once-through boiler tube, as the partition
 * implies it: specific enthalpy (J/kg) and specific volume (m3/kg) at the
 * feed end (0) and the steam end (1) of each section. Within a section the
 * feed end (0) and the steam end (1) of each section. In the economizer and
 * the boiling section the enthalpy is linear in length; the specific volume
 * is linear in the boiling section and log-linear in the economizer. The
 * superheat section is the curve in `steam` (see otsgAxialProfile).
 */
export interface OtsgAxialProfile {
  h: [[number, number], [number, number], [number, number]];
  v: [[number, number], [number, number], [number, number]];
  /** The superheat section point by point: `s` the fraction of the section's
   *  length behind each point (0 at its inlet to 1 at the tube outlet, rising),
   *  `h` and `v` the steam there, linear between points. Its ends are h[2]
   *  and v[2]. */
  steam: OtsgSteamProfile;
}

export interface OtsgSteamProfile {
  s: number[];
  h: number[];
  v: number[];
}

/**
 * Water, steam and gas crossing a node's boundary, followed over the time the
 * phases take to cross the node (operators/phase-traffic.ts). The record is
 * replaced each step and never changed in place, so copies may share it.
 */
export interface PhaseTraffic {
  /** One per connection end, open from `lo` to `hi` metres above the node's
   *  floor. Rates are positive into the node. */
  ends: Array<{
    id: string; lo: number; hi: number;
    liquid: number;                 // kg/s
    steam: number;                  // kg/s
    gas: number;                    // mol/s, non-condensible
  }>;
  /** Steam made in the node's water by heat and flashing, kg/s; negative when
   *  it condenses. Not what comes off its surface: made by the heat of
   *  rods standing out of it (rodHeat in rising-gas.ts) or of a fire over
   *  it, or drawn off by gas diluting the steam (phase-traffic.ts). */
  boiling: number;
  /** The part of `boiling` made at a known height, between `lo` and `hi`
   *  metres above the floor: on each section of a rod bundle, on debris lying
   *  on the floor. It lifts only the water above it. The rest is made (or
   *  condensed) all through the still water. kg/s. */
  made?: Array<{ id: string; lo: number; hi: number; steam: number }>;
}

export interface FlowNode {
  /** It has been said that water is running into the liquid here (liquid-limits.ts). */
  saidWaterIn?: boolean;
  /** It has been said that the liquid here is too hot to last (liquid-limits.ts). */
  saidBreaksDown?: boolean;
  /** How far into freezing it has been said to be: begun, or set (liquid-limits.ts). */
  saidFreezing?: 'begun' | 'set';
  id: string;
  /** The fuel a core of one node holds, from `bottom` to `top` metres above
   *  its floor, as the resistance the whole of it is to the whole flow. A hole
   *  in the barrel takes its part from here (core-cells.ts fuelToHole). */
  fuelPassage?: { bottom: number; top: number; passage: FrictionPassage };
  label: string;

  // Fluid state
  fluid: FluidState;

  // Geometry
  volume: number;                   // m³
  hydraulicDiameter: number;        // m - for heat transfer correlations
  flowArea: number;                 // m² - cross-sectional flow area
  height?: number;                  // m - vertical height (for phase separation)
  /** The flame its gas would have, or had when it caught fire, if that would detonate; and whether it has been said (detonation.ts). */
  detonation?: { speed: number; hydrogen: number; said: boolean };
  passageLength?: number;           // m - from end to end, for a pipe or a bundle of tubes. Absent for a room or a vessel
  fittings?: number;                // velocity heads lost in a pipe's bends, tees and ends (pipeFittings in factory.ts)

  // Elevation for natural circulation: the node's base, absolute (the
  // ground under the component plus the component's own elevation)
  elevation: number;                // m - height relative to reference
  // Plan position and ground height of the component this node came from
  // (surface water: where a leak lands, whether the node is flooded)
  position?: { x: number; y: number };
  groundHeight?: number;

  // Containment hierarchy
  // Every flow node must be "inside" something else - either another node or atmosphere
  // If containerId is undefined/null, this node is exposed to atmosphere
  // When a node ruptures, fluid escapes to its container (or atmosphere)
  // Air ingress can occur through connections to atmospheric nodes
  containerId?: string;             // ID of containing FlowNode (undefined = atmosphere)

  // Optional: Condenser properties (only for condenser nodes)
  heatSinkTemp?: number;            // K - cooling water inlet temperature
  coolingWaterFlow?: number;        // kg/s - cooling water mass flow rate, its pump at rated speed
  coolingWaterPumpId?: string;
  /** Cools a gas: condenserUA is from the gas to the water, its own film included. */
  coolsGas?: boolean;      // the pump that moves it (PumpState.closedLoop)
  condenserUA?: number;             // W/K - overall heat transfer coefficient × area

  // (The node-level ice buffer that used to live here is gone. It was a
  // latent-heat accumulator that pinned T at 273.15 K, forced phase to
  // 'liquid', and FABRICATED energy to make the books balance
  // - `internalEnergy += energyDeficit` - which is why a node whose water had
  // gone cold read as "pinned at 273.16 K" forever. Ice is now a real (u, v)
  // state; the solid fraction lives on the fluid as FluidState.iceFraction and
  // comes out of the water properties' sub-triple branch. See
  // docs/ice-vapor-region.md.)

  // How far the phases stand apart: 1 with a sharp surface between clear
  // water and dry steam, 0 for one mixture throughout. A readout; the draws
  // and the views use the void profile itself (operators/phase-profile.ts).
  separation?: number;
  /** Two regions, one over the other, each with a temperature of its own
   *  (two-region.ts, operators/vessel-layers.ts). `fluid` keeps the totals. */
  layers?: VesselLayers;
  // The node as it is on average over the step, for one the step's own flow
  // replaces more than once: what leaves it is priced there
  // (operators/flushed-node.ts). Stamped on the integrator's working copy
  // after the first stage, never on an accepted state.
  outflowState?: FlowNode;
  /** Oxidants this step's reactions use up faster than it can follow, and how
   *  fast each may change meanwhile (operators/starved-oxidant.ts). Set for a
   *  step's stages only. */
  starvedOxidant?: { steam?: StarvedOxidant; O2?: StarvedOxidant };
  // What has been crossing this node's boundary, phase by phase, which is
  // what its void profile is worked out from. Two-phase nodes only; absent
  // until the first step, when the phases stand still and apart.
  phaseTraffic?: PhaseTraffic;
  /** The throats of a bank of jet pumps (operators/jet-pump.ts). */
  jetPump?: import('./operators/jet-pump').JetPumpState;
  /** A swirl separator's barrels (phase-profile.ts, "Swirl separators"). */
  swirl?: {
    units: number;                  // barrels in parallel
    diameter: number;               // m, inside one barrel
    vaneTangent: number;            // tangential over axial velocity
    /** Axial velocity through the barrels, m/s: kept by phase-traffic.ts. */
    speed: number;
  };

  // Fission-product aerosol plated out onto this node's surfaces, mol of
  // each class (the gas entries of the composition stay zero). Deposited
  // activity stays put - it no longer rides gas transport toward the
  // environment, and nothing puts it back up yet. See operators/aerosol.ts
  // for what settles it, and gas-properties.ts for the classes.
  deposited?: GasComposition;

  // Governor valve for turbines (0-1)
  // 0 = fully closed, 1 = fully open
  // Affects flow resistance into the turbine
  governorValve?: number;

  // This node IS a steam turbine: the expansion operator advects header
  // enthalpy into it and takes the stage work back out. Stamped by the
  // factory on turbine-generator nodes. The operator used to find its
  // turbines by LABEL ("...turbine...") - which made a valve named
  // "Turbine Stop Valve" a second turbine and charged it the whole
  // expansion, and would do the same to a pipe labelled "Turbine to
  // Condenser".
  steamTurbine?: boolean;

  /** The bypass valve that unloads this machine in place of its own governor
   *  and stop valves (TurbineGeneratorComponent.bypassValveId). */
  bypassValveId?: string;

  // Electric heater power currently deposited into this node's fluid (W).
  // Generic - any tank can have heaters (pressurizer heaters being the
  // canonical use). Set by a heater-power controller actuator (or the user);
  // deposited as dEnergy by HeatGenerationRateOperator.
  heaterPower?: number;
  // Installed heater capacity (W) - upper bound for heater actuators.
  heaterCapacity?: number;
  // W - what trace heating round it can give at most (trace-heating.ts).
  traceHeating?: number;
  // false = the heaters' electrical supply is dead, so heaterPower (and trace
  // heating) heats nothing (the setting is kept; the heat comes back with the power).
  // Absent = powered, which is every plant without the electrical model.
  // Written by the electrical solve (simulation/electrical.ts).
  heaterPowered?: boolean;

  // Steam turbine machine nodes, electrical model only (see electrical.ts):
  // the turbine is tripped - its stop valves are shut and it admits nothing.
  turbineTripped?: boolean;
  // What the turbine admits under its speed governor: the governor valve
  // setting plus the governor's speed correction, as the control valves have
  // actually stroked to (0-1). Absent = no speed governor, and the governor
  // valve alone sets the admission.
  governorAdmission?: number;

  // Internal obstructions that reduce available cross-sectional area at certain elevations
  // Used for accurate liquid level calculation when components are inside this node
  // (e.g., a core barrel inside a reactor vessel annulus)
  internalObstructions?: Array<{
    bottomElevation: number;        // m - elevation of bottom of obstruction (relative to node bottom)
    topElevation: number;           // m - elevation of top of obstruction
    crossSectionalArea: number;     // m² - area occupied by the obstruction
  }>;

  /**
   * Moving-boundary once-through SG tube side (docs/otsg-moving-boundary-
   * design.md). Present only on heatExchanger tube nodes built with
   * tubeModel: 'moving-boundary'.
   *
   * ONE SECTION is integrated state: the economizer, as the (mass, energy)
   * pair (m1, U1) - how much cold feed is in the tube and how warm it has
   * got are both genuine dynamics (the history of feed that has not yet
   * boiled), updated by its own transit and energy balances. Its linear
   * profile is DERIVED from the pair: mean u1 = U1/m1 running up to
   * saturation, so the cold end is 2 u1 - u_f (see otsg.ts OtsgSlug). No
   * feed enthalpy prices the standing water, which is what let a
   * feed-temperature change reprice the whole slug in one step, and a
   * standing slug under a hot wall can now WARM instead of only shortening.
   * Everything else is SOLVED on every evaluation
   * (evaluateOtsgPartition): the boiling/superheat split from the node's
   * mass and energy, the superheat energy from the WALL (the steam's
   * approach to its own metal), and the node's PRESSURE from the volume
   * constraint - the sections have to pack into the tube. That pressure is
   * published as the node's fluid.pressure (OtsgPartitionConstraintOperator):
   * the uniform (u,v) read of a tube holding cold slug and hot steam is
   * biased tens of bar low, and the flow solver was steering on it.
   */
  otsg?: {
    m1: number;              // kg - subcooled section mass (integrated)
    U1: number;              // J  - subcooled section energy (integrated)
    /** J/kg - saturated-liquid energy at the pressure the (m1, U1) pair was
     *  last reconciled to. The economizer boundary moves with pressure
     *  relative to it (flash on the way down, boiling-section liquid joining
     *  on the way up - otsg.ts reconcileSlug); written back with the pair
     *  from exact partition solves only. Undefined until the first solve. */
    uFRef?: number;
    /** kg, integrated - steam standing beyond what a developed boiling
     *  section would have handed on, measured at PRef (Pa), the pressure the
     *  partition was last published at. See OtsgSlug. */
    steamExcess?: number;
    /** No water in the tube when the ledger was written (OtsgSlug.dry) */
    dry?: boolean;
    PRef?: number;
    heatArea: number;        // m2 - this bundle's tube heat-transfer area
    shellNodeId: string;     // gas-side flow node
    /** Fraction of the shell stream this bundle sees (1 when it is the only
     *  bundle in the shell). Parallel bundles occupy equal shares of the
     *  shell's free-flow area, so they pass equal shares of its mass flow at
     *  the same velocity: the gas film coefficient is unchanged, only the
     *  carrying capacity mdot*cp each bundle marches against is divided. */
    gasShare?: number;
    /** The bundle's tube metal as fixed axial zones of equal length, feed end
     *  to steam end; the water sections slide over them (otsgZoneOverlaps).
     *  Saves from before the zones carry three per-section nodes here, which
     *  simply run as three fixed zones. */
    metalNodeIds: string[];
    /** Stamped by the solver each step attempt when the tube's boiling or
     *  superheat exchange answers faster than the step: the rate operator
     *  then replaces the live Q2 + Q3 with zoneRate (W into the water per
     *  metal zone), the exact integral of the stiff duty over the step, set
     *  after the first stage. See stampStiffOtsgTubes. Transient - re-stamped
     *  every attempt and cleared on the accepted state. */
    wallImplicit?: {
      arm: 'pinned' | 'free';
      /** 1/s - -d(stiff duty)/dU, from a partition probe */
      k: number;
      /** W - the stiff duty at the step's start (Q2 pinned, Q3 free) */
      q0: number;
      zoneQ2: number[];
      zoneQ3: number[];
      /** how the zones divide a change of the stiff duty: on the pinned arm
       *  each zone's boiling conductance (W/K), on the free arm its share of
       *  the superheat section's area */
      share: number[];
      zoneRate?: number[];
    };
    /** Transient cache of the last sectioned evaluation, for the draw-
     *  enthalpy hook and displays. Derived data - safe to serialize, safe
     *  to lose. */
    /** Derived cache: a full partition solve plus its tangent, for reuse
     *  on nearby states. The RK solver evaluates constraints and rates on
     *  six internal stages plus the candidate every step; re-solving the
     *  partition exactly on each (a 1-D pressure root find with property
     *  calls inside) was ~95% of the whole simulation's property traffic.
     *  Within a small band of the anchor the pressure moves on its tangent
     *  and the sections are carried; outside it, or when the anchor is
     *  stale, the full solve runs and re-anchors - so fast transients pay
     *  full price and quiet stages pay nothing. */
    partitionLin?: {
      m: number; U: number; m1: number; U1: number; uFRef?: number;
      P: number;
      dPdm: number; dPdU: number; dPdm1: number; dPdU1: number; dPdExcess: number;
      ev: unknown;
    };
    /** Derived cache: the full partition evaluation for exactly these
     *  (mass, energy, m1) inputs, written by OtsgPartitionConstraintOperator
     *  and reused by the rate operator and sensors on the same state. The
     *  key fields say which inputs it was solved for - a consumer whose
     *  state has moved re-solves. Never serialized intent; harmless if it
     *  is. */
    partitionCache?: {
      forMass: number;
      forEnergy: number;
      forM1: number;
      forU1: number;
      forUFRef?: number;
      forSteamExcess?: number;
      ev: unknown;
      /** false when the entry rode the partitionLin tangent: its sections
       *  are the anchor's, good for stage rates but not for invariants -
       *  exact consumers re-solve over it. */
      exact: boolean;
    };
    /**
     * W/m2-K - tube-side steam film for the superheat section, as the last
     * duty pass computed it from the section's own state and bore
     * (otsgSteamFilmConductance). Cached because the wall pin that closes the
     * partition is built BEFORE the partition is evaluated, so it cannot
     * compute a film from an eval that does not exist yet; a film is a
     * property and moves slowly, so one step of lag is immaterial.
     *
     * Absent on the first step, where the pin falls back to H_TUBE_STEAM.
     */
    hSteamFilm?: number;
    /** W/m2-K - the economizer's tube-side liquid film from the last duty
     *  pass, carried for the same reason as hSteamFilm above and falling back
     *  to H_TUBE_LIQUID on the first step. */
    hLiquidFilm?: number;
    lastEval?: {
      P: number;
      /** Pa per kg - the partition pressure's response to added mass, from a
       *  finite-difference re-solve. The pressure solver's compliance for
       *  this node comes from HERE: the generic rho*V/K linearization prices
       *  a packing boiler as soft mush and admits inflow the partition
       *  answers with tens of bar. */
      dPdm: number;
      hSteamOut: number;     // J/kg - vapor-draw enthalpy (superheat carried)
      hLiquidOut: number;    // J/kg - liquid-draw enthalpy (section 1 mean)
      vSteamOut: number;     // m3/kg - specific volume of the steam hSteamOut prices
      vLiquidOut: number;    // m3/kg - section 1 mean specific volume
      TSat: number;          // K
      T3: number;            // K - superheat section MEAN temperature
      TSteamOut: number;     // K - temperature of the steam offered at the outlet
      lengthFracs: [number, number, number];
      /** The axial state profile a nozzle part-way up the bundle draws
       *  from (otsgAxialProfile): each section's end states, feed end
       *  first. */
      profile: OtsgAxialProfile;
    };
  };

  /**
   * A once-through bundle's SHELL: the gas temperature at each height of the
   * bundle, as the bundles' gas march left it (OtsgPartitionConstraintOperator
   * publishes it on every state).
   *
   * The shell node holds the gas the whole bundle holds, so its temperature
   * is the MEAN of the profile along the tubes - not the temperature at
   * either end. What leaves through a nozzle leaves at the profile's value
   * THERE: `TDraw[k]` is the gas leaving metal zone k (feed end first), and
   * `lo`/`hi` are the elevations of the shell's lowest and highest
   * connection, between which the bundle lies. Read through
   * shellDrawTemperature. Replaced, never mutated (state clones share it).
   */
  shellGasProfile?: { lo: number; hi: number; TDraw: number[] };

  /** Tube side of a sectioned exchanger (operators/sectioned-exchanger.ts). Its
   *  metal is the nodes of its convection pairs' zones. */
  sections?: {
    shellNodeId: string;
    /** The part of the shell's stream this bundle takes: 1 / bundles. */
    shellShare: number;
    /** The tubes turn back: each stretch of shell fluid meets two zones. */
    uTube: boolean;
  };
  /** K, either side of a sectioned exchanger: its stream at even steps along
   *  the bundle from end 0. The node is at the mean of it, and a line draws
   *  what stands at its own place (FlowConnection.fromBundlePosition).
   *  Replaced, never mutated (state clones share it). */
  streamProfile?: number[];

  /**
   * Heat-exchanger shell nodes only: how the shell-side fluid meets the tubes,
   * which is what its film coefficient is made of (shellFilmCoefficient).
   * 'cross' is a bank of tubes the fluid crosses row by row (a helical
   * bundle); 'along' is flow down the length of straight or U tubes, which
   * the node's own hydraulicDiameter and flowArea describe. Written by the
   * factory; never mutated.
   */
  shellBundle?:
    | { flow: 'cross'; tubeOD: number; pitchRatio: number; faceArea: number; fouling?: number }
    | { flow: 'along'; fouling?: number };

  // Boundary condition flag
  // If true, this node's fluid state is fixed and should not be updated by physics operators
  // Used for atmosphere and other infinite reservoirs
  isBoundary?: boolean;

  // Turbine extraction port properties (only for extraction nodes)
  extractionPressure?: number;        // Pa - target extraction pressure for this port
  parentTurbineId?: string;           // ID of the parent turbine component

  /**
   * Turbine SWALLOWING CAPACITY: the steam flow the machine's first-stage
   * nozzles can pass at their design inlet conditions (kg/s), and the inlet
   * pressure that rating belongs to (Pa).
   *
   * A turbine is a fixed set of choked nozzles, not an open pipe - it cannot
   * pass whatever a connection offers it. Without this the momentum solver's
   * startup transients (thousands of kg/s for a step or two) came back out of
   * the expansion as multi-gigawatt power readings.
   */
  ratedSteamFlow?: number;
  designInletPressure?: number;

  /**
   * Turbine nodes (exhaust and stage alike): the DESIGN-POINT PEAK isentropic
   * efficiency of this machine's blading, from the component's `efficiency`
   * property. Stamped on the exhaust node only - a stage node's machine is
   * its `parentTurbineId`. See turbine-efficiency.ts: the operating-point
   * efficiency is this times the blade-speed and wetness factors.
   */
  isentropicEfficiency?: number;

  /**
   * Turbine nodes: the isentropic enthalpy drop (J/kg) the stage TERMINATING
   * at this node takes with the whole steam path at its design pressures.
   *
   * It is the reference the blade-speed ratio is measured against - a stage
   * is at its optimum u/c when it is taking its design drop at rated speed -
   * so without it there is no off-design efficiency curve. Stamped by the
   * factory (stampTurbineStageDesign) from the plant's seeded steam
   * path, and frozen on the component so a resume from a tripped plant does
   * not re-rate the machine against its own transient.
   *
   * Since blade geometry became explicit this is no longer what the running
   * expansion measures against: it is the duty the DEFAULT blade diameter
   * below is sized for, and a diagnostic. A machine that declares its own
   * diameter is priced against that diameter, not against this.
   */
  designStageDrop?: number;

  /**
   * Turbine stage geometry - the three numbers the blade-speed ratio is made
   * of (see turbine-efficiency.ts). Stamped on every node of a machine's
   * stage chain by the factory (stampTurbineStageDesign).
   *
   * `bladeDiameter` is the stage's MEAN blade diameter (m) - either the one
   * the component declares for the whole rotor, or, for a machine that
   * declares none, the diameter that puts this stage at its optimum
   * blade-speed ratio on its design drop. `ratedRpm` is the generator's
   * synchronous speed, 120 f / poles. `optimumBladeSpeedRatio` is this
   * stage's own nu_opt, from its degree of reaction AND its row count;
   * `bladeRows` is how many rows of real blading this (coarse) modelled stage
   * stands for, which is what keeps the blade speed of a whole LP section's
   * worth of duty down to something blading is built for.
   */
  bladeDiameter?: number;
  ratedRpm?: number;
  optimumBladeSpeedRatio?: number;
  bladeRows?: number;
}

// ============================================================================
// Connections between nodes
// ============================================================================

export interface WallSectionState {
  nodeId: string;
  alsoNodeId?: string;
  bottom: number;
  top: number;
  temperature?: number;             // K
  strength?: number;                // share of its cold strength
  creepDamage?: number;
  flapAngle?: number;               // rad
  flapRate?: number;                // rad/s
}

export interface ThermalConnection {
  id: string;
  fromNodeId: string;               // Thermal node ID
  toNodeId: string;                 // Thermal node ID

  // Conduction parameters
  conductance: number;              // W/K - k*A/L for this connection

  // --------------------------------------------------------------------
  // Optional temperature-dependent heat paths. Both are plain data (no
  // closures) so they survive save/load, and both ADD to `conductance`
  // rather than replacing it - a connection may carry solid conduction,
  // gap radiation, and a packed bed at once.
  // --------------------------------------------------------------------

  /**
   * Gray-body radiation across a gap (m2): Q += sigma * radiationCoeff *
   * (T_from^4 - T_to^4). The coefficient folds the radiating area and the
   * gray-body exchange factor together, so a connection across a
   * concentric annulus supplies A_inner / (1/e_in + (r_in/r_out)(1/e_out - 1)).
   *
   * This is what carries decay heat across the gas gap between a hot
   * reflector and the vessel wall once flow has stopped - above ~800 K it
   * beats natural convection outright, and it is the reason a gas reactor
   * can shed decay heat with every pump dead.
   */
  radiationCoeff?: number;
  /** That radiation crosses a space in this flow node, from `bottom` (m above the
   *  node's) up over `height`. Water is opaque to it: the part of the space that
   *  is under water carries none. */
  throughGas?: { flowNodeId: string; bottom: number; height: number };

  /**
   * Conduction through a packed bed of spheres, whose effective
   * conductivity depends strongly on temperature (radiation across the
   * voids, ~T^3) and on the gas filling it. Recomputed every step from the
   * live gas composition, so depressurising a pebble bed continuously
   * degrades its conduction instead of stepping.
   */
  packedBed?: {
    /** Flow node whose gas fills the bed voids */
    gasNodeId: string;
    /** Void fraction (-), ~0.39 for randomly packed spheres */
    voidFraction: number;
    /** Sphere diameter (m) - sets the radiative mean free path */
    particleDiameter: number;
    /** Particle surface emissivity (-) */
    emissivity: number;
    /**
     * Shape factor (m) converting effective conductivity to conductance:
     * conductance = k_eff * shapeFactor. For the average-to-surface path
     * of a uniformly heated cylinder of height H this is 8*pi*H.
     */
    shapeFactor: number;
    /**
     * Solid conduction in series with the bed - the receiving structure's
     * own half-thickness, which the bed must push heat through before it
     * reaches that node's mean temperature. Shape factor in metres
     * (conductance = k(T) * seriesShapeFactor); for an annulus of height H
     * from r_in to r_mid that is 2*pi*H/ln(r_mid/r_in). Kept live rather
     * than pre-evaluated because it is a fifth of the total resistance in a
     * pebble-bed reflector path, not a rounding error.
     */
    seriesShapeFactor?: number;
  };

  /**
   * Conduction through a block of nuclear graphite, whose conductivity
   * falls by roughly half between room temperature and operating
   * temperature. Evaluated every step at the mean of the two node
   * temperatures: conductance += 1 / (1/(k(T) * shapeFactor) + 1/seriesConductance).
   *
   * This is the outer half of a reflector, from the radius where its lumped
   * temperature sits out to the steel barrel wrapped around it. For an
   * annulus of height H that shape factor is 2*pi*H/ln(r_out/r_mid).
   */
  /**
   * The fuel-to-clad path of a fuel pin: pellet interior r/(4 k_fuel(T)) in
   * series with the pellet-clad gap in series with half the clad wall
   * t/(2 k_clad(T)). Evaluated every step from the two node temperatures
   * (solid-properties.ts fuelPinConductance).
   *
   * This is the one heat path where temperature-dependent conductivity
   * changes the reactor's own behaviour rather than just a wall's lag: UO2's
   * k falls by a factor of 3.7 between 300 and 2000 K, so the pellet's
   * average-to-surface drop - and therefore fuel centerline temperature, and
   * therefore Doppler feedback - rises faster than linearly with power. With
   * a frozen conductance the feedback was linear in flux and the fuel could
   * not run away, which is not how a fuel pin behaves.
   *
   * The gap is in here too, because a gap conductance is only meaningful next
   * to the resistances it sits between (gap.width = 0, the default, means a
   * closed end-of-life gap - see FuelGap).
   */
  rodConduction?: {
    /** Pellet radius (m) - the r in r/(4k) */
    pelletRadius: number;
    /** Clad wall thickness (m) - the t in t/(2k) */
    cladThickness: number;
    /** Rod OUTER area this connection covers (m2). All three resistances are
     *  referred to this area, which is the convention the conductance is
     *  built on. */
    rodOuterArea: number;
    /** Which fuel: 'uo2' or 'uranium-metal' */
    fuelMaterial: SolidMaterial;
    /** Which clad: 'zircaloy' for an LWR pin, 'stainless-steel' for a fast
     *  reactor's */
    cladMaterial: SolidMaterial;
    /** The gap itself - width, fill gas, contact pressure. Plain data, so it
     *  survives save/load like everything else on a connection. */
    gap: FuelGap;
  };

  /**
   * Heat going along a rod bundle, from the middle of one section of it to the
   * middle of the next: conduction in what is left of the material, and (with
   * `channel`) radiation up and down the passages between the rods. See
   * operators/rod-axial-heat.ts. The connection is wired lower -> upper.
   */
  rodAxial?: {
    material: SolidMaterial;
    /** Middle of one section to the middle of the next (m) */
    length: number;
    /** How long the lower section is and the upper, where they are not both that (m) */
    sections?: [number, number];
    channel?: {
      /** Cross-section of the passages between the rods (m2) */
      area: number;
      hydraulicDiameter: number;
      /** Rod outside of one section (m2) */
      rodArea: number;
      emissivity: number;
      /** What the bundle stands in, and how high above that node's bottom the
       *  middle of the lower section is (m): water shuts the passages. */
      flowNodeId: string;
      bottom: number;
      /** Where the upper section stands in a node of its own: that, and how high
       *  its foot is in it. */
      upper?: { flowNodeId: string; bottom: number };
    };
  };

  /** Conduction between two layers of one slab (thicknesses in m), half of each
   *  at its own temperature. */
  layers?: { material: SolidMaterial; area: number; from: number; to: number };

  /** Radiation over a spent-fuel rack. */
  enclosure?: PoolEnclosure;

  graphiteConduction?: {
    /** Through pebble matrix, where it is not reflector graphite. */
    matrix?: boolean;
    /** Shape factor (m): conductance = k(T) * shapeFactor */
    shapeFactor: number;
    /**
     * Fixed conductance in series (W/K) - the receiving metal's own
     * half-thickness. Omitted means none.
     */
    seriesConductance?: number;
    /**
     * The same series path, but LIVE in temperature: conductance =
     * k_material(T) * shapeFactor, with the shape factor in metres (A/(t/2)
     * for a slab's inner half). Use this rather than `seriesConductance` where
     * the receiving solid's conductivity actually moves - a steel core barrel
     * goes from 54 to 27 W/m-K between cold and 800 C, and this is the only
     * place in the model where a steel wall's k sits on a conduction path
     * instead of behind a convection film, so it is the only place it can.
     * Both may be given; they are separate resistances in series.
     */
    seriesSolid?: {
      material: SolidMaterial;
      /** m - conductance = k(T) * shapeFactor */
      shapeFactor: number;
    };
  };

  /**
   * A path whose size follows how much of a node is still there: the whole
   * conductance (solid, bed and radiation alike) is multiplied by
   * mass/initialMass of this thermal node. A pebble bed draining out through
   * a broken discharge chute (PebbleSpillRateOperator) leaves a shorter bed,
   * and every path through it - kernels to matrix, bed to side reflector -
   * shrinks with it.
   */
  scaleWithMassOf?: string;

  /** Stamped by the solver each step attempt when this path relaxes faster
   *  than the step: the constant duty (W, from-node to to-node) it carries
   *  through the stages instead of the live conductance. See
   *  operators/stiff-convection.ts. Transient - re-stamped every step. */
  implicitDuty?: number;
}

/**
 * Two of the bodies round the space over a spent-fuel rack that radiate at each
 * other, and the shape of that space (operators/pool-enclosure.ts).
 */
export interface PoolEnclosure {
  from: 'rack' | 'water' | 'wall' | 'cover' | 'rubble';
  to: 'rack' | 'water' | 'wall' | 'cover' | 'rubble';
  poolId: string;
  side: number;                     // m - square in plan
  depth: number;                    // m - floor to cover
  rackTop: number;                  // m above the floor - top of the fuel
  rackNodeId: string;               // cladding of the rack's top section
  reach: number;                    // m - from the middle of that section to its top
  channelArea: number;              // m2 - passages between the rods
  hydraulicDiameter: number;        // m - of those
  rodArea: number;                  // m2 - rod outside in that section
  rodEmissivity: number;
  wallEmissivity: number;
  /** Absent: no cover, and the sky in its place. */
  coverEmissivity?: number;
  /** Share of the rack that the pieces of a cover that fell in hide. */
  rubble?: number;
}

/** One liquid lying on the floor of one node: kg, and J on that liquid's own
 *  scale. Everything else about it follows (spillState). */
export interface SpillBed {
  nodeId: string;
  coolant: string;
  mass: number;
  energy: number;
  /** It has been said that it is there (liquid-limits.ts). */
  said?: boolean;
}

export interface ConvectionConnection {
  id: string;
  thermalNodeId: string;            // Solid node
  flowNodeId: string;               // Fluid node
  /** Stamped by the solver each step attempt: this pair's relaxation time
   *  is shorter than the step, so for this step it exchanges the constant
   *  duty `implicitDuty` (W, wall to fluid) instead of the live
   *  correlations. See operators/stiff-convection.ts. Transient - re-stamped
   *  every step. */
  implicitThisStep?: boolean;
  implicitDuty?: number;
  /** The part of that in the upper of two regions. */
  implicitUpperDuty?: number;
  /** This wall touches the fluid node only where this flow connection leaves
   *  it (a valve body on a boiler tube's outlet), so it exchanges heat with
   *  the fluid standing there and not with the node's average. See
   *  operators/nozzle-fluid.ts. */
  nozzleFlowId?: string;
  /** One zone of a sectioned exchanger's tubes, and the side of them this is:
   *  its heat is the exchanger's to say (operators/sectioned-exchanger.ts). */
  section?: { tubeNodeId: string; side: 'tube' | 'shell'; zone: number };

  // Heat transfer parameters
  surfaceArea: number;              // m² - total wetted surface area (when fully submerged)
  /** Conductive resistance (m²K/W, referred to surfaceArea) in series with
   *  the film: insulation or a liner between the fluid and the metal node.
   *  The exchanged heat is (T_wall - T_fluid) / (1/h + R) per unit area.
   *  The layer is massless - it carries no heat of its own. */
  seriesResistance?: number;
  // Heat transfer coefficient computed dynamically based on flow
  /** The wall is ice: what melts off it thickens the condensate film on it. */
  meltingWall?: boolean;

  // Tube/rod geometry for liquid-level-dependent heat transfer
  // If specified, effective surface area scales with liquid level
  // Surface area is assumed uniformly distributed over the height
  tubeBottomElevation?: number;     // m - bottom of tubes/rods relative to flow node bottom
  tubeHeight?: number;              // m - vertical extent of tubes/rods

  // Characteristic length for the convection correlation (m): tube OD / rod
  // diameter for bundles. Falls back to the flow node's hydraulic diameter
  // when absent - which for large vessels is meters and badly underestimates
  // h (Nu*k/D with node-scale D was the main reason SG heat transfer ran
  // ~10x low).
  //
  // This is the HEATER's dimension, and it is the right length for the
  // correlations that describe something happening ON the heater - Bromley
  // film boiling wants the cylinder it is blanketing. It is the WRONG length
  // for the channel correlations (Dittus-Boelter, Churchill-Chu), which want
  // the passage the coolant is flowing through. See flowHydraulicDiameter.
  characteristicDiameter?: number;

  // The coolant passage washing this surface, where it differs from the
  // node as a whole (m², m). A rod bundle is the case that forces the
  // distinction: the core barrel's cross-section is not a flow area, because
  // the rods occupy 36% of it, and the channel's hydraulic diameter
  // (4*A_free/P_wetted, ~17 mm for a PWR lattice) is not the rod diameter
  // (9.5 mm). Both fall back to the node's own values when absent, so a
  // connection that does not care is unaffected.
  flowPassageArea?: number;
  flowHydraulicDiameter?: number;
  /** W - the most this surface can boil off: the steam coming out of a bed of
   *  rubble keeps more water from getting in (operators/rod-collapse.ts). */
  boilingLimit?: number;
  /** m2 - surfaceArea before any of the rods came down (operators/rod-collapse.ts). */
  builtArea?: number;
  /** What flow ALONG a rod bundle carries over a round tube of the same
   *  hydraulic diameter: multiplies Dittus-Boelter (rodBundleFactor). */
  bundleFactor?: number;
  /** m - how rough this surface is to what flows along it. Absent = smooth. Give
   *  it the figure the flow's own friction uses (roughWallFactor). */
  roughness?: number;
  /** The solid stands in the fluid, which goes round it, rather than walling it
   *  in or lining it: a vessel in a room, a rod. A flame is stirred and folded
   *  by these (operators/flame-acceleration.ts). */
  obstacle?: boolean;
  /** The surface is a poured bed of pebbles this wide (m², empty), and carries
   *  heat as one (KTA 3102.2, forcedConvection). */
  pebbleBedArea?: number;

  /** One section of a rod bundle cut up by height. Its part out of the water
   *  is cooled by the gas coming up through the sections below it, not by the
   *  node's average gas (operators/rising-gas.ts). `edge` is the length round
   *  the bundle's foot that gas can come in under (m). Needs tubeBottomElevation,
   *  tubeHeight, flowPassageArea and flowHydraulicDiameter. */
  risingGas?: { column: string; edge: number };

  /** Besides its film, this surface radiates to the water (or, over a pool with
   *  no cover, to the sky: then flowNodeId is what the pool stands in). */
  enclosure?: PoolEnclosure;

  // Surface area follows mass/initialMass of this thermal node (the pebbles
  // still in a draining bed; see ThermalConnection.scaleWithMassOf).
  scaleWithMassOf?: string;
}

export interface FlowConnection {
  id: string;
  fromNodeId: string;               // Upstream flow node
  toNodeId: string;                 // Downstream flow node

  // Flow parameters
  flowArea: number;                 // m² - pipe cross-section
  hydraulicDiameter: number;        // m
  length: number;                   // m - for pressure drop
  elevation: number;               // m - elevation change (+ = upward)
  /** kg/m3 - what stands in the line (updateLineColumns). Unset, before the
   *  first step: whatever is upstream. */
  columnDensity?: number;

  // Connection point elevations (relative to node bottom)
  // If not specified, assumes mid-height of node
  fromElevation?: number;           // m - height of connection at from node
  toElevation?: number;             // m - height of connection at to node

  /** Where this meets a sectioned exchanger's bundle, 0 to 1 along the stream's
   *  way through it (operators/sectioned-exchanger.ts). Unset elsewhere. */
  fromBundlePosition?: number;
  toBundlePosition?: number;

  // Interface smear for two-phase nodes (meters): waves and slosh blur the
  // phase boundaries by this much either way (default 0.1). 0 = a still, sharp
  // surface. It does not promise a pure draw: a nozzle near the surface pulls
  // the other phase through whatever this says (pullThroughVoid).
  fromPhaseTolerance?: number;      // m - tolerance at fromNode connection
  toPhaseTolerance?: number;        // m - tolerance at toNode connection
  /** m - the line ends in spray nozzles making drops this wide, at the `from`
   *  end and at the `to` end. Water arriving through one of these into the
   *  vapour space of a node falls as drops and washes aerosol out of the gas
   *  on the way down (operators/aerosol.ts). Unset or 0 = a plain open end,
   *  which is a stream and washes nothing. */
  fromDropDiameter?: number;
  toDropDiameter?: number;

  // Vertical extent of the offtake opening (m). A draw samples the node's
  // phase profile averaged over [elevation - h/2, elevation + h/2] instead
  // of at a point, so a level sweeping past a finite opening crossfades the
  // drawn density/enthalpy instead of stepping. Unset or 0 = the bore.
  fromOpeningHeight?: number;       // m - opening height at fromNode
  toOpeningHeight?: number;         // m - opening height at toNode

  /** This line runs into the throat of the jet pump at one of its ends, as
   *  the jet or as what the jet drags along (operators/jet-pump.ts). */
  jetStream?: import('./operators/jet-pump').JetStream;

  // Holes of a sparger the line ends in, their area adding up to flowArea.
  // Unset = one open end. Only how it stirs a vessel of two regions
  // (operators/vessel-layers.ts) asks for it.
  fromHoleDiameter?: number;        // m
  toHoleDiameter?: number;          // m

  // FORM loss coefficient: ΔP = K * 0.5 * ρ * v², with v in this
  // connection's flowArea. This is the Reynolds-INDEPENDENT part of the
  // resistance and only that - entrances, exits, bends, the valve body, a
  // turbine's nozzle rows, a tube bank crossed in crossflow. WALL friction is
  // no longer folded in here: it is derived live from the geometry below and
  // the Churchill correlation (see pipe-friction.ts), because it depends on
  // Reynolds number by a factor of 2-3 over the range a plant visits and is
  // what makes the pressure drop linear rather than quadratic in a trickle.
  // So 0 is a legitimate value - a bare pipe run with no fittings - and
  // throttling scales this term alone, since a part-shut valve does not
  // lengthen the pipe.
  resistanceCoeff: number;

  /**
   * m - the length the MOMENTUM equation uses for this connection's fluid
   * inertia (L/A), when that is not the same as the bore's own `length`.
   * Defaults to `length`.
   *
   * The two differ only where a connection carries fluid that is not in its
   * own bore. Folding an in-line valve into its neighbour
   * (collapse-valves.ts) is the case: the open run either side of the seat
   * still has to be accelerated, so its L/A adds to the seat's in series -
   * but it is a wide pipe, not the seat's narrow throat, and charging its
   * WALL FRICTION at the seat's bore and roughness would be wrong by the
   * diameter ratio (and more, now that f is Reynolds-dependent). So the run's
   * inertia comes here and its friction goes on `frictionPassages`, each at
   * the geometry it actually has.
   */
  inertiaLength?: number;

  // m - absolute wall roughness of this connection's bore. Defaults to
  // commercial steel pipe (ROUGHNESS_COMMERCIAL_STEEL, 45 µm); drawn tubing
  // is some thirty times smoother. Only enters through eps/D in the friction
  // correlation, so it matters most in large bores at high Reynolds number,
  // where it sets the fully-rough plateau.
  roughness?: number;

  // Wetted passages this connection's flow crosses BESIDES its own bore,
  // each charged wall friction at its OWN Reynolds number. The case this
  // exists for is a heat exchanger: the hydraulic model carries resistance on
  // connections and not on nodes, so a bundle's tubes have to be charged to
  // the lines either side of it (weight 0.5 each), and the tubes' velocity is
  // nothing like the connecting pipe's.
  frictionPassages?: FrictionPassage[];

  /**
   * This line ends in a gas turbine's blading, and this is what the blading
   * lets through (kg/s per sqrt(Pa kg/m3)), by Stodola's cone law
   *     mdot = C sqrt(P1 rho1 (1 - (P2/P1)^2))
   * Set by the factory from the machine's rated flow (stampGasTurbineCones).
   */
  coneConstant?: number;

  // Check valve - allows flow only in forward direction (from -> to)
  hasCheckValve?: boolean;          // If true, prevents reverse flow

  // LOCA (Loss of Coolant Accident) - pipe break
  breakFraction?: number;           // 0-1, fraction of flow area that is broken (0 = no break)
  breakDischargeCoeff?: number;     // Discharge coefficient for break flow (default 0.6)

  // Break connection metadata (set when component bursts)
  isBreakConnection?: boolean;      // True if this is a burst-created connection
  burstSourceNodeId?: string;       // Which node burst to create this connection
  // The way the break faces, as a PLAN bearing in world coordinates:
  // radians, 0 = +x (east), π/2 = +y (north). Each view projects it onto its
  // own screen, so the plan and the 2.5D picture spray the same way and the
  // spray points at the ground the water actually runs to.
  breakDirection?: number;

  // A nozzle left with no line on it, opened by the factory to whatever the
  // component stands in (its container, else the open air) - see
  // openLoosePortsToSurroundings. The component and port it opens, so the
  // views can hang its flow arrow on the nozzle itself: there is no plant
  // connection to find it by.
  openPort?: { componentId: string; portId: string };

  /** What the wind adds to the pressure outside this opening, Pa (building-leakage.ts). */
  windPressure?: number;
  /** The leaks of a building's room (building-leakage.ts), which sets flowArea. */
  leak?: import('./building-leakage').LeakState;
  /** A building's blowout panel: the building. Its ValveState is `<node>-vent`. */
  ventOf?: string;
  /** The duct from a building's room up its exhaust stack (building-exhaust.ts). */
  exhaust?: import('./building-exhaust').ExhaustDuct;

  // Current flow state (computed by solver)
  massFlowRate: number;             // kg/s (positive = from -> to)
  currentFlowPhase?: 'liquid' | 'vapor' | 'mixture';  // What phase is currently flowing

  // Stamped once per step attempt by the implicit-advection pass (from the
  // step-START state): true = this connection's transport is applied by the
  // once-per-step donor-cell solve, and the explicit advection operator,
  // the throughput sanity guard, and the material-Courant ceiling all skip
  // it. The stamp - not a re-derivation - is what every consumer reads, so
  // one step's booking can never split a connection between both schemes.
  implicitAdvection?: boolean;

  // Target flow rate (computed from pressure balance, for debugging)
  targetFlowRate?: number;          // kg/s - what flow would be at equilibrium

  // Steady-state flow (what flow would be without momentum effects)
  steadyStateFlow?: number;         // kg/s - instantaneous flow from pressure balance

  // Flow momentum (for inertial effects)
  inertance?: number;               // m⁻¹ - L/A ratio (length/area)
  // Note: inertance = length / flowArea
  // The momentum equation: ρ * inertance * d(flow)/dt = ΔP

  // Choked flow state (computed by flow operator)
  isChoked?: boolean;               // True if flow is limited by sonic velocity
  /** Throat Mach number, as the fraction of critical (choked) mass flow.
   *  Exactly 1 at the sonic limit. Normalizing on the critical flux rather
   *  than on stagnation density is what makes that true - a genuinely sonic
   *  throat carries only ~0.56-0.6 of rho_stagnation * c_stagnation. */
  machNumber?: number;

  // === Debug fields (populated by momentum operator for display) ===
  // These are for debugging only and may not always be present
  debug?: {
    flowPhase: 'liquid' | 'vapor' | 'mixture';  // What phase is flowing
    rho_flow: number;               // kg/m³ - density of flowing phase
    dP_driving: number;             // Pa - total driving pressure (pressure + gravity + pump)
    dP_friction: number;            // Pa - friction pressure drop (always opposes flow)
    dP_net: number;                 // Pa - net accelerating pressure
    dMassFlowRate: number;          // kg/s² - acceleration rate
    isChoked?: boolean;             // True if flow is choked (sonic velocity)
    machNumber?: number;            // throat Mach = ṁ / ṁ_choked (1 at sonic)
  };
}

// ============================================================================
// Neutronics State (simplified point kinetics)
// ============================================================================

/**
 * Some of a core's control rods, which move together. Banks may stand among each
 * other: each has its rods where it says, and what is anywhere is all of them.
 */
export interface RodBank {
  name?: string;
  /** Of all the rods in the core; if none of them says, they have the same. */
  share?: number;
  /** How its rods are spread over the core's rings, from the middle out (evenly, by area). */
  rings?: number[];
  /** They come up from underneath, and not down from the top. */
  fromBelow?: boolean;
  /**
   * Where the one rod position of the core (0 in, 1 out) has this bank start out,
   * and where it has it all the way out ([0, 1]). With [0, 0.6] and [0.4, 1] the
   * second starts when the first has gone two thirds of the way.
   */
  travel?: [number, number];
  /** Stuck here (0 in, 1 out), whatever the rest do. */
  stuckAt?: number;
}

/** A core worked out in parts (operators/region-neutronics.ts). */
export interface CoreRegions {
  /** As in core-grid.ts */
  levelBounds: number[]; ringBounds: number[];
  /** By cell, [level * rings + ring]: the nodes it is made of. */
  cells: Array<{ fuel: string; moderator?: string; coolant: string }>;
  /** fuel[c][d]: the share of the fuel built into cell c that is now in cell d. */
  fuel: number[][];
  banks: RodBank[];
  /** All the rods together, in banks' worth as BANK in lattice.ts. */
  rods: number;
  /** What the rods take (negative) at evenly spaced positions from all in to all out, as the core was at the start. */
  worthCurve: number[];
  /** By point of the core's mesh, adding to precursorConcentration. */
  precursors: number[];
}

export interface NeutronicsState {
  // Link to the core this neutronics state belongs to
  // If null/undefined, neutronics is disabled (no core present)
  coreId: string | null;            // ID of the vessel/core component
  fuelNodeId: string | null;        // ID of the thermal node for fuel (a nodalized core's first cell; see fuelNodeIds)
  coolantNodeId: string | null;     // ID of the flow node for coolant

  // Reactor power
  power: number;                    // W - current fission power
  nominalPower: number;             // W - 100% rated power

  // Reactivity (dimensionless, often expressed in $ or pcm)
  reactivity: number;               // Δk/k

  // Point kinetics parameters
  promptNeutronLifetime: number;    // s (Λ) - typically ~1e-5 to 1e-4 for LWRs
  delayedNeutronFraction: number;   // β - typically ~0.0065 for U-235

  // Delayed neutron precursor groups (simplified to 1 group for now)
  precursorConcentration: number;   // Relative units
  precursorDecayConstant: number;   // 1/s (λ) - effective value ~0.08

  // Neutron source, in NEUTRONS PER SECOND emitted in the core. The kinetics
  // add S = s_n * E_fission / (P_nominal * Λ) to dN/dt, which gives the
  // subcritical equations the positive steady state N_ss = S*Λ/(-ρ) - the
  // source-driven level a real shut-down core sits at. See
  // operators/neutronics.ts for the physical basis of each term; the factory
  // sizes them from the core's fuel inventory at build time.
  spontaneousFissionSource?: number; // n/s - U-238 spontaneous fission (always present)
  irradiatedFuelSource?: number;     // n/s - curium/photoneutrons at the pools' full-power
                                     //       equilibrium, scaled by the live inventory
  startupSourceRate?: number;        // n/s - installed startup source (0 = none)

  // Reactivity feedback coefficients. When latticeParams is present these
  // are DIAGNOSTIC slopes at the reference point (the lattice model is
  // evaluated directly instead); coolantTempCoeff remains live physics (the
  // small spectral term the lattice does not model).
  fuelTempCoeff: number;            // Δρ/ΔT_fuel (Doppler), typically negative
  coolantTempCoeff: number;         // Δρ/ΔT_coolant, sign varies
  coolantDensityCoeff: number;      // Δρ/Δρ_coolant (void coefficient)

  /**
   * SOLID-moderator temperature feedback, for a core whose moderator is
   * graphite rather than its coolant (every gas-cooled reactor).
   *
   * A water reactor's moderator and coolant are the same substance, so its
   * feedback is carried by `coolantDensityCoeff` and the terms below are
   * absent. A graphite-moderated core is the other way round: the helium
   * moderates nothing, so almost ALL of its feedback lives here and the
   * coolant terms are near-vacant. A pebble-bed core splits it three ways,
   * and a design that states them typically gives:
   *
   *   doppler    negative     U-238 resonance broadening raises the
   *                           resonance integral and so capture, not fission
   *   moderator  negative     bulk graphite heating hardens the spectrum:
   *                           up-scatter probability rises with phonon
   *                           availability, so thermalization gets less
   *                           efficient
   *   reflector  POSITIVE     heating the over-moderated side
   *                           reflector cuts carbon's capture cross-section,
   *                           so more neutrons survive there and a larger
   *                           fraction is reflected back into the core
   *
   * Each is tied to its own thermal node, which is the point: the doppler
   * and moderator terms act PROMPTLY (pebble temperatures are
   * strongly coupled to fission and moderation) while the reflector term is
   * DELAYED, because pebble heat leaves mainly with the helium. Hanging the
   * coefficients off separate thermal masses reproduces that spread of time
   * constants without modelling it explicitly.
   */
  moderatorTempCoeff?: number;      // Δρ/ΔT of the solid moderator (pebble matrix)
  reflectorTempCoeff?: number;      // Δρ/ΔT of the reflector

  /**
   * A nodalized core's cells (core-grid.ts), by thermal node id: the share
   * of PROMPT FISSION power each one makes, and the share of the
   * fission-product INVENTORY it holds. Absent for a single-node core.
   *
   * The two differ, and it matters: the operating power shape is top-peaked
   * (MEDUL puts fresh pebbles at the top), while MEDUL also mixes all six
   * passes at every location, so the inventory - and therefore decay heat -
   * is nearly uniform per unit volume. The heat source redistributes when
   * fission stops, which is the start of every accident the cells exist for.
   */
  cellShares?: Record<string, { power: number; inventory: number }>;
  /** The core worked out part by part: cellShares' power is then the answer and
   *  not given. Absent, it is one point and its power keeps its shape. */
  regions?: CoreRegions;
  /**
   * The fuel and moderator thermal nodes feedback reads, mass-weighted.
   * A nodalized core has many of each; `fuelNodeId` / `moderatorNodeId`
   * remain the single-node form, and the lists win where both are present.
   *
   * Reactivity reads the MASS-WEIGHTED MEAN rather than the peak, because
   * that is the basis a stated coefficient is normally measured on - a
   * core-average fuel temperature. Release reads the
   * cells individually - that is the whole reason they exist.
   */
  fuelNodeIds?: string[];
  moderatorNodeIds?: string[];
  /** Coolant flow nodes of a nodalized core, bottom level first. Density and
   *  temperature feedback read the aggregate: total water mass over total
   *  volume, which is the core-average steam density the ingress worth is a
   *  function of (a single level would be off by the ~2x density ratio
   *  between the core inlet and outlet). */
  coolantNodeIds?: string[];
  /** How much of the fuel stands in each of those, where they also hold what is
   *  below or over the core (rods: in a PWR twice as much water as the core). */
  coolantShares?: number[];
  /** Thermal node whose temperature drives moderatorTempCoeff. */
  moderatorNodeId?: string;
  /** Thermal nodes whose MASS-WEIGHTED mean drives reflectorTempCoeff (a
   *  split reflector has an inner and an outer shell). */
  reflectorNodeIds?: string[];
  /** K - reference temperatures the two coefficients are slopes about. */
  refModeratorTemp?: number;
  refReflectorTemp?: number;

  // Lattice model for direct nonlinear feedback evaluation. When present,
  // reactivity is computed as (k-1)/k from latticeKeff at the CURRENT fuel
  // temperature and coolant density every step - no linearization, no
  // reference-point bookkeeping. Treat as immutable (shared across clones).
  latticeParams?: LatticeParams;

  // Burnable poison worth (Δk/k, >= 0), constant. Only used with
  // latticeParams: subtracted from the lattice reactivity. Sized at build
  // time (user-set or auto-sized for shutdown margin).
  poisonWorth?: number;

  // Reference conditions. For the linear-coefficient path these anchor the
  // feedback terms (physics). For the lattice path they only anchor the
  // BREAKDOWN attribution (excess vs Doppler vs density) and the spectral
  // coolant-temperature term - the total is anchor-independent.
  refFuelTemp: number;              // K
  refCoolantTemp: number;           // K
  refCoolantDensity: number;        // kg/m³

  // Control rod worth
  controlRodPosition: number;       // 0-1 (0 = fully inserted, 1 = fully withdrawn)
  controlRodSpeed?: number;         // 1/s - how fast a rod controller is moving them through the step being taken
  controlRodWorth: number;          // Total reactivity worth when fully inserted

  // Built-in positive reactivity margin (enrichment excess) so criticality
  // sits at partial rod insertion. Without it, rods-fully-withdrawn is
  // exactly critical at reference conditions and a rod controller has no
  // authority to raise power. Default 0 preserves legacy behavior.
  excessReactivity?: number;        // Δk/k, >= 0

  // Soluble boron (operator control, CVCS boration/dilution).
  // Worth scales with the water density actually in the core, so at high
  // concentrations voiding REMOVES absorber and the effective moderator
  // density coefficient can flip sign (the positive-MTC failure mode).
  boronPpm?: number;                // ppm currently in the coolant
  boronTargetPpm?: number;          // ppm the operator is borating/diluting toward
  boronWorthPerPpm?: number;        // Δk/k per ppm at reference density (negative), default -8e-5

  // There is deliberately NO stored `decayHeatFraction` here. There used to
  // be, seeded at a literal 0.07 by the factory and only ever rewritten by a
  // threshold-and-clamp analytic curve in the legacy forward-Euler operator -
  // so on the shipping solver it sat forever at 7% while the real decay heat
  // was in the pools below, and the debug panel dutifully reported the
  // literal. The honest fraction is derived on demand from the pools:
  // see getReactorPowerState() in operators/rate-operators.ts.

  // Fission-product decay heat pools (W per group). Each group g builds up
  // toward f_g * P_fission with time constant 1/lambda_g and releases its
  // power into the fuel alongside prompt fission heat:
  //   dQ_g/dt = lambda_g * (f_g * P_fission - Q_g)
  // Thermal power deposited = (1 - sum f_g) * P_fission + sum Q_g, which
  // equals P_fission at equilibrium and 4.6%/3.1%/1.9% of prior power at
  // 10 s / 100 s / 1000 s after shutdown (ANS-5.1, see DECAY_HEAT_GROUPS).
  decayHeatPools?: number[];
  /** Only inside a solver step: the pools it started from (W) and its length
   *  (s). See DECAY POOLS OVER A STEP in operators/neutronics.ts. */
  decayHeatStep?: { from: number[]; dt: number };

  // SCRAM state
  scrammed: boolean;
  scramTime: number;                // Simulation time when SCRAM occurred
  scramReason: string;              // Reason for the SCRAM

  // Reactivity breakdown (for debugging)
  reactivityBreakdown: {
    excess: number;                 // Built-in excess (enrichment margin after poisoning)
    controlRods: number;            // Reactivity from control rods
    doppler: number;                // Fuel temperature feedback
    coolantTemp: number;            // Coolant temperature feedback
    coolantDensity: number;         // Coolant density feedback
    boron?: number;                 // Soluble boron (density-weighted)
    moderatorTemp?: number;         // Solid moderator (graphite matrix) feedback
    reflectorTemp?: number;         // Reflector feedback - POSITIVE in a graphite core
    together?: number;              // All but excess and rods, where a core in regions cannot tell them apart
  };

  // Diagnostic values (for debugging feedback calculations)
  diagnostics: {
    fuelTemp: number;               // Current average fuel temperature (K)
    coolantTemp: number;            // Current average coolant temperature (K)
    coolantDensity: number;         // Current average coolant density (kg/m³)
  };
}

// ============================================================================
// Energy Balance Diagnostics
// ============================================================================

export interface EnergyDiagnostics {
  // Total energy in system
  totalFluidEnergy: number;         // J - sum of all flow node internal energies
  totalSolidEnergy: number;         // J - sum of all thermal node energies (m*cp*T)

  // Heat transfer rates (W)
  heatTransferRates: Map<string, number>;  // Connection ID -> heat rate (W)

  // Key flows for display
  fuelToCoreCoolant: number;        // W - heat from fuel to core coolant
  coreCoolantToSG: number;          // W - heat from SG primary to secondary
  sgToSecondary: number;            // W - heat from SG tubes to secondary side

  // Energy added/removed this timestep
  heatGenerationTotal: number;      // W - total fission + decay heat
  advectedEnergy: number;           // J - energy moved by flow this timestep
}

// ============================================================================
// Complete Simulation State
// ============================================================================

export interface SimulationState {
  time: number;                     // s - simulation time

  // Node collections
  thermalNodes: Map<string, ThermalNode>;
  flowNodes: Map<string, FlowNode>;

  // Connections
  thermalConnections: ThermalConnection[];
  convectionConnections: ConvectionConnection[];
  flowConnections: FlowConnection[];

  // Reactor physics
  neutronics: NeutronicsState;

  // Component states (valves, pumps, etc.)
  components: ComponentStates;

  // Energy balance diagnostics (populated by operators)
  energyDiagnostics?: EnergyDiagnostics;

  // Pressure model diagnostics (populated by FluidStateOperator)
  // Maps flow node ID to the base pressure used for pressure feedback calculation
  liquidBasePressures?: Map<string, number>;

  /** Open runs folded into a valve seat, old connection id -> seat id.
   *  See CollapsedConnections. */
  collapsedConnections?: CollapsedConnections;

  // Component burst tracking
  burstStates?: Map<string, BurstState>;
  burstConfig?: BurstConfig;
  atmosphereRelease?: AtmosphereRelease;

  // Cumulative NCG moles vented through boundary nodes (atmosphere) - the
  // radiological source term is the Xe/CsI entries (integrated by RK45)
  environmentalRelease?: GasComposition;

  /** The same release cut up by opening and time, for the offsite consequence
   *  model. Only there when the plant asks for it (PlantState.consequences). */
  releaseLog?: import('./release-log').ReleaseLog;

  // Pending events for GameLoop to emit (set by constraint operators like BurstCheckOperator)
  pendingEvents?: Array<{ type: string; message: string; data?: Record<string, unknown> }>;
  // Timed accident sequence from the preset (see scenario-types.ts) and how
  // many of its events have fired. Fired by fireDueScenarioEvents.
  scenario?: { events: ScenarioEvent[]; fired: number };
  // Ground (derived once from the plant's height field; never mutated) and
  // the water standing on it (see operators/surface-water.ts)
  terrain?: TerrainModel;
  surfaceWater?: SurfaceWaterState;

  /** Salt and metal lying on floors, by bed (operators/spill-bed.ts). */
  spills?: Map<string, SpillBed>;
  // The plant's electrical network, when the plant turns the electrical model
  // on (PlantState.electrical). Absent = every load is powered, which is what
  // every plant was before the model existed. See simulation/electrical.ts.
  electrical?: ElectricalState;
}

// ============================================================================
// Electrical power (optional; see simulation/electrical.ts)
// ============================================================================

/**
 * Voltage class of a supply or a load. A load runs only from a supply of its
 * own class: 'dc' is a battery-backed DC bus (control power), 'lv' is AC at
 * 1 kV and below (480 V motor control centres), 'mv' is AC above 1 kV up to
 * 35 kV (4.16-13.8 kV switchgear for big motors), 'hv' is transmission
 * voltage, which nothing is connected to directly.
 */
export type VoltageClass = 'dc' | 'lv' | 'mv' | 'hv';

export type ElecElementKind = 'offsite' | 'bus' | 'transformer' | 'breaker' | 'diesel' | 'battery' | 'generator';

/**
 * A piece of the distribution network: something power flows THROUGH or
 * comes FROM. Sources are 'offsite' (the switchyard's connection to the
 * grid), 'diesel' and 'battery'; 'bus', 'transformer' and 'breaker' carry
 * power from their feeds to whatever is fed from them.
 *
 * The configuration fields are copied from the plant at build time; the
 * runtime fields below them are what the solve owns and what the history
 * snapshots carry.
 */
export interface ElecElement {
  id: string;
  kind: ElecElementKind;
  label: string;
  /** Upstream element ids this is fed from, normal supply first. */
  feeds: string[];
  /** Output voltage (V). A breaker takes its feed's, resolved every solve. */
  voltage: number;
  /** Output is DC (batteries and the buses they feed). */
  dc: boolean;
  /** Transformer primary voltage (V): the feed must match it. */
  inputVoltage?: number;
  /** Continuous rating (W). Infinity for a bus, which has no rating of its own. */
  ratingW: number;

  // --- configuration and state by kind ---
  /** offsite: the grid is there. */
  available?: boolean;
  /** breaker: contacts closed. A trip opens them. */
  closed?: boolean;
  /** diesel: the engine is running (it may still be coming up to speed). */
  running?: boolean;
  /** diesel: seconds from a start signal to carrying load. */
  startTime?: number;
  /** diesel: seconds since the start signal. */
  startElapsed?: number;
  /** diesel: start on a dead bus it feeds, without an operator. */
  autoStart?: boolean;
  /** diesel: fuel left, as joules of rated-output-equivalent. */
  fuelJ?: number;
  fuelCapacityJ?: number;
  /** battery: energy stored in the cells (J) and their capacity. */
  energyJ?: number;
  capacityJ?: number;
  /** battery: most the cells can deliver (W). */
  dischargeW?: number;
  /** battery: charger output (W). The charger carries the DC load first. */
  chargerW?: number;

  /** generator: output breaker closed (on the plant's buses, or the grid). */
  online?: boolean;
  /** generator: turbine tripped - stop valves shut. */
  turbineTripped?: boolean;
  /** generator: rotor speed, fraction of rated (synchronous). */
  speed?: number;
  /** generator: inertia constant H (s) - rotor energy at rated speed over rated power. */
  inertiaH?: number;
  /** generator: turbine shaft rating (W), the basis of H. ratingW is the electrical rating. */
  shaftRatedW?: number;
  genEfficiency?: number;
  speedGovernor?: boolean;
  /** generator: governor droop (fraction: 0.05 = valves shut at 105% speed). */
  droop?: number;
  /** generator: overspeed trip (fraction of rated speed). */
  overspeedTrip?: number;
  /** generator: the speed governor's reset term (valve fraction, -1..1): 0 on the grid. */
  govReset?: number;
  /** generator: where the control valves actually are under the speed governor (0-1). */
  govValve?: number;
  /** generator: shaft power from the turbine (W), display. */
  mechW?: number;
  /** generator: power sent to the grid (W), display. 0 unless synchronized. */
  exportW?: number;
  /** generator: tied to a live grid, which holds its speed. */
  synchronized?: boolean;

  // --- solved each accepted step ---
  energized: boolean;
  /** Power delivered out of this element (W). */
  demandW: number;
  /** battery: into the cells (W) / out of the cells (W). */
  chargeW?: number;
  cellsW?: number;
  /**
   * Protective relay thermal state: a first-order lag of (demand/rating)^2,
   * so its steady value at rated load is exactly 1 and the element trips
   * when it passes 1 (inverse-time overcurrent). Cools while unloaded.
   */
  overload: number;
  tripped: boolean;
  /** A configuration problem (wrong voltage, missing supply), for the panel. */
  fault?: string;
}

export type ElecLoadKind = 'pump' | 'fan' | 'mov' | 'porv' | 'controller' | 'rps' | 'heater' | 'rod-drive';

/** Something that needs power to work. Keyed by its plant component id. */
export interface ElecLoad {
  id: string;
  kind: ElecLoadKind;
  label: string;
  supplyId?: string;
  voltageClass: VoltageClass;
  /** Nameplate electrical rating (W), for display and the class choice. */
  ratedW: number;
  // --- solved each accepted step ---
  demandW: number;
  powered: boolean;
  fault?: string;
}

export interface ElectricalState {
  elements: Record<string, ElecElement>;
  loads: Record<string, ElecLoad>;
  /** Element ids, every feed before whatever it feeds. */
  order: string[];
}

export interface ComponentStates {
  pumps: Map<string, PumpState>;
  valves: Map<string, ValveState>;
  checkValves: Map<string, CheckValveState>;
  controllers: Map<string, ControllerState>;
  /** Trip logic cabinets (trip-logic.ts). Absent = none. */
  trips?: Map<string, TripLogicState>;
}

// ============================================================================
// Process Controllers (auto-tuned PI loops)
// ============================================================================

export type ControllerSensorKind =
  | 'node-level'        // liquid level in a flow node (m from node bottom)
  | 'node-pressure'     // flow node pressure (Pa)
  | 'node-temperature'  // flow node temperature (K)
  | 'connection-flow'   // mass flow rate of a flow connection (kg/s)
  | 'reactor-power'     // neutronics power as fraction of nominal (0-1+)
  /**
   * Fraction of a moving-boundary boiler's tube length that is superheated
   * steam (0-1). This is the feedwater variable a once-through SG actually
   * has: it is 0 when the bundle is flooded, approaches 1 as it dries out,
   * moves monotonically with feed flow, and every value in between is
   * reachable at any power - which is what distinguishes it from level (a
   * once-through boiler has none), from outlet temperature (pinned at T_sat
   * whenever the bundle is wet, so the setpoint is unreachable exactly when
   * the controller most needs to act) and from pressure (whose response to
   * feed changes sign between the flooded and dry sides).
   */
  | 'otsg-superheat-fraction'
  /**
   * Temperature of the steam a moving-boundary boiler tube offers its outlet
   * (K) - the main-steam thermocouple. targetId is the tube flow node. It is
   * the quantity a plant is designed to, so it is the natural target for a
   * feed trim (hotter steam -> more feed); but it stops moving at both ends -
   * a flooded tube reads saturation however flooded it is, a dried-out one
   * reads its steam-end metal - so there the error keeps the right sign and
   * loses its slope. otsg-superheat-fraction keeps a slope everywhere.
   */
  | 'otsg-outlet-temperature'
  /** How far a valve is open (0-1), and how fast a pump turns (fraction of
   *  rated): what trip logic asks of other equipment. */
  | 'valve-position'
  | 'pump-speed';

export type ControllerActuatorKind =
  | 'valve-position'    // ValveState.position (0-1)
  | 'pump-speed'        // PumpState.speed target (0-1)
  | 'governor-valve'    // FlowNode.governorValve on a turbine node (0-1)
  | 'heater-power'      // FlowNode.heaterPower (W)
  | 'control-rods';     // NeutronicsState.controlRodPosition (0-1)

/**
 * A generic auto-tuned process controller: one sensor, one actuator, a
 * setpoint. Gains are derived each step from the plant's own physics
 * (see ControlSystemOperator) unless manually overridden. Controllers are
 * DEVICES, not physics: they may saturate, rate-limit, and dead-band.
 */
/**
 * One measurement: a plant signal, a constant, or an arithmetic combination of
 * them. A controller's MEASUREMENT and its SETPOINT are both expressions, so
 * the loops a plant actually needs can be written down instead of hard-coded:
 *
 *   feed follows steam    pv = feed flow,  sp = {scale: steam flow, by: 1.02}
 *   two-out-of-three      pv = {op:'max', inputs: [tA, tB, tC]}
 *   differential level    pv = {op:'diff', inputs: [upstream, downstream]}
 *   margin to saturation  pv = {op:'diff', inputs: [T_sat_signal, T_node]}
 *
 * Putting the ratio on the SETPOINT rather than the measurement is deliberate:
 * a feed/steam ratio as a measurement divides by a steam flow that is legally
 * zero at startup, while a setpoint that scales with steam flow is finite
 * everywhere and is what a real ratio station computes.
 */
export type ControllerSignal =
  /** A plant measurement - the leaf of every expression. */
  | { op?: 'signal'; kind: ControllerSensorKind; targetId: string }
  /** A fixed number, in the units of whatever it is combined with. */
  | { op: 'const'; value: number }
  /** a*factor + offset - unit conversion, bias, ratio stations. */
  | { op: 'scale'; input: ControllerSignal; factor: number; offset?: number }
  /** Sum, first-minus-the-rest, product, first-over-the-rest, extrema. */
  | { op: 'sum' | 'diff' | 'product' | 'ratio' | 'min' | 'max'; inputs: ControllerSignal[] };

export interface ControllerState {
  id: string;
  label: string;
  /** 'auto' = closed loop; 'manual' = hold manualOutput (bumpless transfer back) */
  mode: 'auto' | 'manual';

  /** What the loop measures. A bare {kind, targetId} is one signal - the shape
   *  every existing preset uses - and anything else is an expression over
   *  signals (see ControllerSignal). */
  sensor: ControllerSignal;
  /** Setpoint in the measurement's SI units (reactor-power: fraction of
   *  nominal). An expression here tracks another measurement - ratio,
   *  cascade, or a programmed setpoint. */
  setpoint: number | ControllerSignal;

  /** Seconds between scans of this loop (default 0.5). The loop is solved as a
   *  continuous one with a lag of half this, the delay its scans put in it on
   *  average; see ControlSystemOperator.lagged. */
  scanPeriod?: number;

  /** Optional feedforward measurement (three-element control): commanded
   *  flow starts from this measured flow, PI only trims the residual.
   *  The canonical use is feedwater = steam flow + level trim. */
  feedforward?: {
    kind: 'connection-flow';
    targetId: string;
  };

  actuator: {
    kind: ControllerActuatorKind;
    /** valve id / pump id / flow node id (governor, heater) / '' for rods */
    targetId: string;
    min: number;          // output lower limit (0-1 or W)
    max: number;          // output upper limit
    rateLimit: number;    // max |d(output)/dt| in output units per second
  };

  /** Scales the closed-loop time constant: >1 faster, <1 gentler. Default 1. */
  aggressiveness: number;
  /** Rod controllers only: block WITHDRAWAL above this power (fraction of
   *  nominal, default 1.0) - the rod-withdrawal permissive of a real plant.
   *  A temperature-mode rod controller has no intrinsic power ceiling (with
   *  a strong SG, T_cold barely depends on power), so this is what stops the
   *  reactor at rated power. Insertion is never blocked. */
  powerLimit?: number;
  /** Reverse-acting loop (more output DECREASES the sensor reading, e.g.
   *  spray valve on pressure, steam valve on upstream pressure). */
  invert?: boolean;
  /** Manual gain override (advanced): Kp in output-units per sensor-unit,
   *  Ki in output-units per sensor-unit-second. Undefined = auto-derive. */
  gains?: { kp: number; ki: number };
  /** Output to hold in manual mode */
  manualOutput?: number;

  // ---- runtime state (updated once per accepted solver step) ----
  lastOutput: number;
  lastError: number;
  /** Where the actuator actually IS, as opposed to what the loop last
   *  commanded (lastOutput). The command can jump; the actuator
   *  moves toward it at its rate limit on every accepted step, so nothing
   *  the plant sees ever jumps. Undefined until the first step (then the
   *  command). Not used by rod controllers. */
  actual?: number;
  /** integral part of the command (output units); undefined while in
   *  manual, and until the loop first runs in automatic */
  integral?: number;
  /** Each measurement the loop takes: as last read, and as it comes through the
   *  loop's lag (ControlSystemOperator.lagged). */
  signals?: Record<string, { measured: number; lagged: number }>;
  /** Rod controllers: how fast the rods are asked to move, as a fraction of
   *  their rate limit, withdrawal positive. */
  rodDemand?: number;
  /** Where the actuator is expected to be when the step being taken ends. Only
   *  while that step is taken. */
  planned?: number;
  /** most recent auto-derived gains, for display/debugging */
  lastAutoGains?: { kp: number; ki: number };
  /** false = the cabinet has no power: the loop does not run, nor move its
   *  actuator, which stays where it was (fail as-is). Absent = powered. */
  powered?: boolean;
  /** How long (s) the loop has been pinned at an authority limit with the
   *  error still demanding more. Reset the moment it comes off the limit or
   *  the error changes side. See checkAuthority() in control-system.ts. */
  saturatedFor?: number;
  /** |error| when the present run of saturation began, so the check can ask
   *  whether the loop is RECOVERING at its limit or losing, without needing a
   *  threshold on the error itself. */
  saturationStartError?: number;
  /** Set once a run of saturation has been reported, cleared when the loop
   *  comes off its limit, so a recurrence is reported again but a standing
   *  condition is not reported every step. */
  saturationWarned?: boolean;
}

export interface PumpState {
  id: string;
  running: boolean;
  speed: number;                    // 0-1 target speed (setpoint)
  effectiveSpeed: number;           // 0-1 actual current speed (after ramp/coast)
  ratedHead: number;                // m - head at rated conditions
  ratedFlow: number;                // kg/s - flow at rated conditions
  efficiency: number;               // 0-1 - pump efficiency for work calculation
  connectedFlowPath: string;        // Flow connection ID this pump drives
  /**
   * Further discharge lines off the same outlet. The impeller drives every
   * line leaving it with one head, set by their COMBINED flow (see
   * pumpDischargeFlow). Absent when the pump has a single discharge line.
   */
  branchFlowPaths?: string[];
  /**
   * Set on a condenser's cooling water pump: it drives a loop of its own that is
   * not part of the plant's flow network. There is nothing in that loop but
   * friction, so its flow goes with its speed (pumpDischargeFlow).
   */
  closedLoop?: boolean;
  rampUpTime: number;               // seconds - time to reach full speed from stopped
  inertiaTime: number;              // seconds - rated torque would stop the rotor in this (pumpInertiaTime)
  npshRequired: number;             // m - NPSH required by pump (NPSHr)
  /**
   * Absolute elevation of the motor, m (the pump's base plus
   * PumpComponent.motorElevation). Water standing above it drowns the motor
   * (surface-water.ts sets `flooded`); a wave above it takes the pump.
   */
  motorElevation: number;
  /** Standing in water above its motor: the motor is drowned (surface-water.ts). */
  flooded?: boolean;
  /**
   * false = the motor's supply is dead: the pump coasts down exactly as a
   * drowned one does, with `running` (the operator's switch) left as it was,
   * and runs back up when the power returns. Absent = powered.
   * Written by the electrical solve (simulation/electrical.ts).
   */
  powered?: boolean;
  /**
   * A nozzle with no line on it is open to what the pump stands in: the
   * environment, or the component it is inside (`openInto`). The factory
   * gives it a connection there at the nozzle. Such a pump never starts by
   * itself (see openPumpPortsToAir); it can be started from its panel and
   * will then pump onto the ground or into its container, or draw from them.
   */
  openInlet?: boolean;
  openOutlet?: boolean;
  /** Label of the container the open nozzles face; absent = the outside air. */
  openInto?: string;
  /** A building's exhaust fan on one of its rooms: the building (building-exhaust.ts). */
  fanOf?: string;
  /** 'compressor' squeezes a gas (operators/compressor.ts); the other two
   *  differ in how they take cavitation. */
  pumpType: 'centrifugal' | 'positive' | 'compressor';
  /** Compressor: gas density at its inlet at the rated point, kg/m3. */
  ratedInletDensity?: number;
  /** Compressor bolted to this turbine-generator's shaft: no motor of its
   *  own, turns when and as fast as the shaft does. */
  shaftTurbineId?: string;
  // Steam-turbine-driven pump (e.g. turbine-driven AFW): the pump has no
  // motor - its speed follows the steam flow through its drive turbine node.
  // Steam admission is throttled by the governorValve on that node, so the
  // pump works with zero electrical supply as long as steam is available.
  steamDriven?: {
    steamNodeId: string;            // flow node of the drive turbine steam path
    ratedSteamFlow: number;         // kg/s of steam that produces full pump speed
  };
}

export interface ValveState {
  id: string;
  position: number;                 // 0 = closed, 1 = fully open
  failPosition: number;             // Position on loss of power/signal
  connectedFlowPath: string;        // Flow connection ID
  /** Area through the seat wide open (m²), from ValveComponent.seatDiameter. Absent = the full bore of the line. */
  seatArea?: number;
  /**
   * The flow node this valve body's fluid is in. Absent = the valve has a
   * node of its own, under its own id; set = that node was folded into a
   * neighbour (collapse-valves.ts) and this is the neighbour.
   *
   * Read it through `valveBodyNodeId()` rather than directly, so the two
   * cases stay one case at every call site - the inspector showing what the
   * valve is sitting in, a controller sensing it, its wall's burst state.
   */
  bodyNodeId?: string;
  /** The body is not IN bodyNodeId but at the nozzle its line leaves it by: a
   *  boiler tube, whose fluid differs from end to end. Its volume was dropped
   *  at build (the line's other end is a boundary). */
  bodyAtNozzle?: boolean;
  // Relief valve / PORV pressure actuation (set for valveType 'relief'/'porv').
  // The valve is a spring-loaded (relief) or pilot-operated (porv) device: it
  // pops open when the sensed pressure reaches setpoint and reseats when the
  // pressure falls to setpoint*(1-blowdown). The config object is immutable
  // (shared across cloned states); the pop/reseat latch lives in reliefOpen.
  relief?: {
    setpoint: number;               // Pa - pop/open pressure
    blowdown: number;               // fraction - reseat at setpoint*(1-blowdown)
    senseNodeId: string;            // flow node whose pressure actuates the valve
    controlMode: 'auto' | 'open' | 'closed';  // PORV manual override ('auto' for safeties)
  };
  reliefOpen?: boolean;             // latch state between pop and reseat pressures
  /** Relief valves and blowout panels: the pressure (or difference) that works
   *  them as of the last step, Pa, and how fast it is changing, Pa/s. */
  sensed?: { value: number; rate: number };
  /** The same valves: where the stroke is when the step being taken ends. Only
   *  while that step is taken, when position is its average over the step. */
  planned?: number;
  /** The same valves: expected to lift, reseat or let go as this step ends. */
  due?: boolean;
  /**
   * Blowout panel / rupture disc (valveType 'blowout'). A sacrificial plate
   * that lets go at a set DIFFERENTIAL across the two nodes its connection
   * joins, and never recloses.
   *
   * It is the right part for a building's weak spots - a thin internal wall,
   * an access door, a designed relief opening - none of which hold anything
   * like the pressure the wall around them does. Sensing differential rather
   * than one node's absolute pressure is what makes a panel in an internal
   * wall behave: when both compartments pressurise together it stays shut.
   */
  blowout?: {
    /** Pa - the dP this panel actually lets go at: its rated differential
     *  times its own strength draw, so two nominally identical panels do not
     *  blow at the same instant. */
    differential: number;
    ratedDifferential: number;      // Pa - the nameplate figure, before scatter
    scatter: number;                // the draw that got from one to the other
    fromNodeId: string;             // the two nodes the panel separates
    toNodeId: string;
  };
  blowoutOpen?: boolean;            // latched once blown - panels do not reseat
  liftCount?: number;               // cumulative pops (each lift risks sticking open;
                                    // averaged-cycling mode increments fractionally)
  /**
   * false = the actuator has no power. A motor-operated valve stays where it
   * is (fail as-is); a PORV's solenoid drops out and it closes. Absent =
   * powered (spring relief valves never read it). Written by the electrical
   * solve (simulation/electrical.ts).
   */
  powered?: boolean;
}

export interface CheckValveState {
  id: string;
  connectedFlowPath: string;        // Flow connection ID
  /** As ValveState.bodyNodeId - set when this body was folded into a
   *  neighbour. Read through `valveBodyNodeId()`. */
  bodyNodeId?: string;
  /** As ValveState.bodyAtNozzle. */
  bodyAtNozzle?: boolean;
  crackingPressure: number;         // Pa - minimum forward ΔP to open (typically 5-50 kPa)
  // Check valves are passive - they open when forward pressure exceeds crackingPressure,
  // and close when flow reverses. No position tracking needed.
}

// ============================================================================
// Simulation Configuration
// ============================================================================

export interface SimulationConfig {
  // Pressure model for liquid phase
  pressureModel: 'hybrid' | 'pure-triangulation';
  /**
   * How many nested shells a spilled-pebble heap is divided into. Here rather
   * than as a constant in pebble-spill.ts so that it can be VARIED: the right
   * number is whatever the temperature profile has stopped moving at, and the
   * only way to know that is to build the same pile at several values and
   * look (check-heap-shells does exactly that). The oxidant reach does not
   * depend on it at all - that integral is done analytically per shell.
   */
  heapShellCount: number;
}

// Global simulation configuration (can be modified at runtime)
export const simulationConfig: SimulationConfig = {
  // Pure triangulation interpolates pressure directly from steam tables in (u,v) space.
  // The 'hybrid' model is OBSOLETE - it was an attempt to use bulk modulus for pressure
  // feedback but the implementation in FluidStateConstraintOperator was broken and never
  // properly matched FluidStateUpdateOperator. Use pure-triangulation for accurate physics.
  pressureModel: 'pure-triangulation',
  // Set from the convergence study in check-heap-shells, not guessed. The peak
  // temperature of a relaxed 40 t pile converges at first order - each
  // doubling of the count halves the remaining error (8.7 K from 2 to 4
  // shells, 4.7 from 4 to 8, 2.5 from 8 to 16) - so 8 shells sits about 2.5 K
  // from the 16-shell answer and ~5 K from the extrapolated limit, on a 72 K
  // centre-to-surface rise. Going finer costs thermal nodes for a fraction of
  // a percent.
  heapShellCount: 8,
};

// ============================================================================
// Semi-Implicit Pressure Solver Configuration
// ============================================================================

/**
 * Configuration for the semi-implicit pressure-flow solver.
 *
 * The pressure solver removes acoustic (water-hammer) stiffness from liquid nodes
 * by directly solving the linearized pressure-flow coupling once per constraint
 * application and correcting connection flow rates toward mass balance. The
 * correction strength scales continuously with node stiffness (bulk modulus /
 * volume), so non-stiff nodes are left to the explicit RK45 physics.
 */
export interface PressureSolverConfig {
  /** Maximum numerical bulk modulus in Pa (undefined = use physical value).
   *  Setting this caps how stiff the pressure response can be. At K_max = 200 MPa,
   *  a 0.01% density error causes ~20 bar pressure change instead of ~220 bar. */
  K_max?: number;
  /** Fully implicit momentum (RELAP-style semi-implicit pressure-flow solve).
   *
   *  When true, the pressure solver performs the complete backward-Euler
   *  momentum update: end-of-step connection flows are solved simultaneously
   *  with the virtual pressure corrections, with the explicit driving
   *  pressures (hydrostatic heads, gravity, pump curve, friction at the
   *  current flow) on the right-hand side. The explicit
   *  FlowMomentumRateOperator is skipped and flow momentum drops out of the
   *  RK45 error estimate, so the timestep is limited by thermal/neutronic/
   *  phase-change accuracy instead of the marginally-damped acoustic modes of
   *  liquid loops. Backward Euler's damping vanishes as dt -> 0, so capping
   *  maxDt still recovers water-hammer physics.
   *
   *  When false, the solver only corrects flows toward mass balance (the
   *  momentum leg stays explicit in RK45) - the legacy half-implicit scheme. */
  implicitMomentum?: boolean;
  /** Energy-coupled compliance in the implicit closure (the energy leg of
   *  RELAP's full semi-implicit scheme).
   *
   *  A node's pressure response to a flow LEAVING it is
   *  dP = (dP/dm + (h_drawn - h_node) * dP/dU) * dm, not dP/dm alone: the
   *  drawn phase carries an enthalpy anomaly (vapor draw = boil-off
   *  cooling), and for nodes whose pressure is dominated by temperature
   *  (near-empty two-phase remnants and gas spaces, where P ~ P_sat(T)
   *  rides on grams of fluid) the energy a step's own transport moves is
   *  what actually swings the pressure. Without this term the implicit
   *  solve is blind to that feedback and such nodes flip flow direction
   *  every accepted step at any dt (discrete relaxation oscillation - the
   *  post-dryout dt bottleneck). Arriving flows are billed at the
   *  receiver's enthalpy (except the gas share - implicitArrivalEnergy),
   *  with the remainder (wall heat, work, arrival
   *  excess) fed back as a measured source rate from the last accepted
   *  step - zero steady-state bias by construction. Only affects
   *  implicitMomentum mode. */
  energyCompliance?: boolean;
  /** Nearly-implicit advection (see docs/implicit-energy-advection-design.md):
   *  after the once-per-step flow solve, the mass/energy/NCG actually MOVED
   *  by those flows is applied by a donor-cell backward-Euler solve instead
   *  of being integrated explicitly through the RK stages - removing the
   *  material Courant limit (dt <= ~0.4 m/W of the smallest transit node)
   *  the way implicitMomentum removed the acoustic one. Applies only to
   *  connections whose BOTH endpoints are single-phase non-OTSG nodes at
   *  step start (bulk draws, where donor transport is exact); two-phase
   *  separated draws and OTSG nodes keep explicit stage advection and their
   *  Courant ceiling. EXPERIMENTAL - default off. */
  implicitAdvection?: boolean;
  /** Outer re-solve (stage-3 corrector, see the design doc): after the
   *  stages and a probe application of the implicit transport, the
   *  pressure-flow system is solved a second time against the END-of-step
   *  linearization (post-transport pressures, end-state valve response,
   *  chokes, donor enthalpies), and the transport is applied with the
   *  corrected flows instead. Unstamped connections are held as fixed-flow
   *  sources at the flows their stage-explicit transport actually used, so
   *  the flow/transport identity the measured-q closure depends on is
   *  preserved on both sides of the partition. One Picard sweep of the
   *  fully-coupled implicit step. Only acts with implicitAdvection.
   *  EXPERIMENTAL - default off. */
  outerResolve?: boolean;
  /** Log the corrector's largest flow corrections (rate-limited) - which
   *  connections were stale and why. Diagnostic for the stage-3 work. */
  outerResolveDiag?: boolean;
  /** EOS-secant compliance candidate in the dome-crossing pass.
   *
   *  The secant-compliance pass replaces a node's linearized compliance when
   *  the step carries it onto or across the saturated-liquid line, but it
   *  derives the true stiffness from a bulk modulus and the v_f edge, which
   *  only describes nodes that START on the liquid side of the dome: a vapour
   *  or gas node that the step floods solid keeps its soft gamma*P pricing.
   *  With this on, every non-NCG node also gets a candidate compliance read
   *  straight from the tables at the end state the SOLVED flows predict
   *  (mass and donor-cell energy transport plus the measured source), and the
   *  stiffest candidate wins - so any regime the node can land in is covered
   *  with no phase test and no constants. Costs one EOS evaluation per node
   *  per solve.
   *
   *  ON BY DEFAULT since 2026-11-19. It was added experimental and off, for
   *  the failure its own comment predicts: "a vapour or gas node that this
   *  step floods solid keeps its soft gamma*P pricing and overfills exactly
   *  as the hypothesis says". That is not hypothetical - it is what ends
   *  every long Xe-100 DLOFC. A feedwater isolation valve floods solid while
   *  priced on the soft vapour response, takes a 12% liquid over-fill in a
   *  step, reads 1151 bar out of the tables, and ruptures at a threshold of
   *  696 bar - a LOCA manufactured by the compliance, which then drains both
   *  SG tube bundles and lets 199 mol of building air into the secondary.
   *  See docs/otsg-dryout-tangent-failure.md 10.
   *
   *  Measured on turning it on, over the DLOFC window that manufactures the
   *  LOCA: step rejections fall from 29% to 0.18% (84 of 47,240) and
   *  throughput from 6.3x to 17.5x real time, with the tube bundles holding
   *  their 3000 kg instead of emptying and no air entering at all. One EOS
   *  evaluation per node per solve buys all of that.
   *
   *  DO NOT EXPECT A TEST-SUITE SPEEDUP FROM IT. On the branch where this was
   *  first turned on the whole suite went 111 s -> 35 s, which is where the
   *  '3.2x' in the original commit subject came from. That does NOT reproduce
   *  here: re-measured on this branch the suite is 167 s before and 168 s
   *  after, with no individual test moving by more than 3 s and the summed
   *  CPU going 810 s -> 798 s, i.e. inside the noise. The suite that showed
   *  the speedup was a different 36-test suite whose long pole was a case
   *  this fixes; this one is dominated by tests the compliance does not
   *  touch. The justification here is the over-fill, not the clock. */
  eosSecantCompliance?: boolean;
  /** Arriving flows carry their energy excess into the closure IN the step,
   *  for the gas's share of the receiving node.
   *
   *  Off: every arrival is billed at the receiver's bulk enthalpy and the
   *  excess it really deposits reaches the closure one step late through the
   *  measured source q. In a stagnant loop between large temperature
   *  contrasts (a tripped helium primary: core gas into a cooler duct) that
   *  lag runs out of phase with a flow that reverses every step - a period-2
   *  flip-flop of the whole loop at dt >= ~50 ms that nothing damps.
   *  On: the share theta = C_gas/C_total of the node's heat capacity is
   *  billed at the donor's enthalpy in the step (a gas's pressure answers
   *  arriving energy linearly); the water's share is billed as far as it
   *  cannot carry the node across the dome (dry steam into dry steam in full,
   *  a two-phase node between its own h_f and h_g) and lags beyond that. */
  implicitArrivalEnergy?: boolean;
  /** Bill each kilogram of flow for the heat its passing makes a node give up
   *  or take up (a once-through boiler's shell-side duty, the heat off a wall
   *  such as the core's, the work of a turbine stage) instead of leaving that heat at the last step's flows. Off, the
   *  solve over-corrects and the shell flow alternates from step to step. */
  flowSourceSlopes?: boolean;
  /** Price what a node's outlets carry at the state the step takes it to, not
   *  the one it starts in: halfway for a node that drifts, at the end for one
   *  replaced within the step (operators/flushed-node.ts; the integrator's
   *  stages do the same for those). Off, a steam separator holds the PWR and
   *  BWR to ~90 ms steps and the turbine exhaust line to ~130 ms. */
  drawsFollowStep?: boolean;
  /** Re-price connections whose SOLVED flow reversed against the
   *  start-of-step direction from their real donor, and re-solve (up to a
   *  few passes). Without it the closure bills a reversing flow at the
   *  wrong node's enthalpy - a period-2/3 slosh in stagnant gas loops. */
  donorRepick?: boolean;
}

/** Per-step pressure-swing tolerance, shared between the post-step sanity
 *  guard (checkStateSanity) and the implicit solve's PREDICTED swing (the
 *  per-step scheme governor reads it before the stages run). One tolerance
 *  and one scale floor, so the predictive decision and the after-the-fact
 *  guard can never disagree about what "too big" means. */
export const SANITY_PRESSURE_TOLERANCE = 0.2;
export const SANITY_PRESSURE_SCALE_FLOOR = 2e5; // Pa

/** A flow node's rates over the last accepted step. */
export interface NodeRateRecord extends FlowNodeRates {
  /** The part of dEnergy that no flow carried: heat, work, reactions (W). */
  source?: number;
  /** The part of that in the upper of two regions (W). */
  upperSource?: number;
  /** Of `source`, what each wall past the saturation of this water gave it, and
   *  what the rest of the plant was giving that wall (W), by connection. */
  boiling?: Record<string, BoilingDuty>;
}

/** What a wall gave water short of saturation over a step, and was given. */
export interface BoilingDuty { duty: number; drive: number }

/** The regions of a vessel built with `twoRegions`. */
export interface VesselLayers {
  /** What is above the level: integrated. What is below it is the rest of the
   *  node, so whatever knows nothing of regions deals with the lower one. */
  upper: Stuff;
  /** Both of them as last solved. */
  at: Vessel;
  /** Each as a node of its own, while there are two. */
  both?: { lower: FlowNode; upper: FlowNode };
}

/** Default configuration for pressure solver */
export const DEFAULT_PRESSURE_SOLVER_CONFIG: PressureSolverConfig = {
  K_max: undefined,  // Physical K - the direct solve doesn't need a cap for stability
  // Fully implicit momentum is the default (18-38x realtime on the reactor
  // presets vs <1x explicit, with end states matching the explicit reference
  // to ~0.1-1%). The explicit path stays selectable in the UI and via
  // IMPLICIT_MOMENTUM=0 in the test harnesses for water-hammer studies and as
  // the reference implementation. See docs/semi-implicit-flow-solver-plan.md.
  implicitMomentum: true,
  energyCompliance: true,
  implicitAdvection: false,
  outerResolve: false,
  eosSecantCompliance: true,
  implicitArrivalEnergy: true,
  flowSourceSlopes: true,
  drawsFollowStep: true,
  donorRepick: true,
};

// ============================================================================
// Solver Performance Metrics
// ============================================================================

/** Describes what's contributing most to timestep-limiting error */
export interface ErrorContributor {
  nodeId: string;           // Component/node ID
  type: 'mass' | 'energy' | 'throughput' | 'momentum' | 'temperature' | 'power' | 'precursor';
  contribution: number;     // Relative contribution to total error (0-1)
  description: string;      // Human-readable description
}

export interface SolverMetrics {
  // Timing
  lastStepWallTime: number;         // ms - wall clock time for last physics step
  avgStepWallTime: number;          // ms - rolling average

  // Timestep info
  currentDt: number;                // s - adaptive target timestep
  actualDt: number;                 // s - actual timestep used in last step
  dtLimitedBy: string;              // What's limiting dt: operator name, "adaptive", "remaining", or "config.maxDt"
  maxStableDt: number;              // s - stability limit from operators
  stabilityLimitedBy: string;       // Which operator is setting the stability limit
  minDtUsed: number;                // s - smallest dt used recently
  subcycleCount: number;            // Number of substeps in last frame
  totalSteps: number;               // Total simulation steps taken (cumulative)

  // Adaptive timestep info
  retriesThisFrame: number;         // Number of step retries due to state changes
  maxPressureChange: number;        // Maximum relative pressure change in last accepted step
  maxFlowChange: number;            // Maximum absolute flow rate change in last accepted step (kg/s)
  maxMassChange: number;            // Maximum relative mass change in last accepted step
  consecutiveSuccesses: number;     // Steps since last retry (for dt growth)

  // Error contributors - top sources of RK45 error
  topErrorContributors: ErrorContributor[];
  // Set when the flow solve's own error, not the RK45 error above, was the
  // larger of the two on the last accepted step: the node it was worst at, and
  // how much of that node's contents its flows were wrong by. Or, where that was
  // worse still, the controller whose actuator the step had furthest from where
  // it went, and that as a share of what it controls; or the reactor's power, and how far
  // off it was for the coolant those flows misplaced (stepError).
  flowSolveError?: { nodeId: string; relative: number; of?: 'controller' | 'power' };

  // Performance ratio
  realTimeRatio: number;            // sim_time / wall_time (< 1 means falling behind)

  // Warnings
  isFallingBehind: boolean;         // True if can't keep up with real time
  fallingBehindSince: number;       // Simulation time when we started falling behind

  // Per-operator timing (for profiling)
  operatorTimes: Map<string, number>;

  // Last simulation time when metrics were computed (for detecting historical state viewing)
  lastSimTime: number;              // s - simulation time when these metrics were captured
}

// ============================================================================
// Component Burst State
// ============================================================================

/**
 * Tracks burst status for a pressurized component.
 * Burst pressure = the wall's hoop stress at ultimate strength (the rating
 * sizes the wall at the design allowable; see initializeBurstStates).
 * Collapse pressure = calculated from geometry (buckling under external pressure).
 * Break size scales with overpressure: 1% at burst, ~20% at 1.5x, cap at 100%.
 */
/**
 * Where a connection that collapse-valves.ts removed went: the id of the open
 * run either side of a folded valve seat, mapped to the seat that absorbed it.
 *
 * Views are built from the DESIGN, which still has a part per valve and a line
 * per design connection, so they ask about ids the running graph no longer
 * carries. The valve itself answers for its node (ValveState.bodyNodeId); this
 * answers for its line. Without it the 3D scene leaves those pipes uncoloured.
 */
export type CollapsedConnections = Map<string, string>;

export interface BurstState {
  nodeId: string;                    // FlowNode ID
  /**
   * The key this state sits under in `state.burstStates`, and the id its
   * break connection is named for (`break-<boundaryId>`).
   *
   * It is normally the node id, and for every boundary the factory builds it
   * IS the node id - one pressure boundary per node. It exists separately
   * because folding an in-line valve into its neighbour (collapse-valves.ts)
   * leaves TWO walls on one node: the host's own, and the valve body's, each
   * with its own thickness, rating and material. Both see the same pressure
   * and either can be the one that lets go, so both have to stay, and the
   * node id can no longer be what tells them apart.
   */
  boundaryId: string;
  componentId: string;               // Plant component ID (for rendering/events)
  componentLabel: string;            // Human-readable name

  // Calculated at simulation start
  designPressure: number;            // Pa - component's pressure rating (sizes the wall)
  burstPressure: number;             // Pa - where the wall's hoop stress reaches ultimate (~3.7x design)
  collapsePressure: number;          // Pa - external pressure differential to cause buckling
  /**
   * The two branches collapsePressure is the minimum of, at ROOM temperature
   * (Pa) - see factory.ts wallCollapseBranches.
   *
   * They are carried separately because they do not weaken with temperature
   * the same way. The elastic-buckling branch scales with Young's modulus and
   * so derates on EN 1993-1-2's k_E,theta; the hoop-yield branch scales with
   * the yield strength and derates on k_y,theta. For carbon steel at 700 C
   * those are 0.13 and 0.23 - nearly a factor of two apart - and NEITHER of
   * them is the ultimate-strength ratio the burst path uses. Before this split
   * the combined collapse pressure was being derated by that ultimate ratio,
   * a curve belonging to neither of its own failure modes.
   *
   * Absent on a wall the factory could not size (no t/D, so no buckling
   * calculation is possible); the fallback there puts the same admitted guess
   * in both, which makes the hot threshold the more conservative of the two
   * curves. That fallback warns when it is taken.
   */
  collapseElasticPressure?: number;
  collapseYieldPressure?: number;
  /**
   * Pa - the collapse threshold AT THE CURRENT WALL TEMPERATURE, written every
   * accepted step by BurstCheckOperator next to `hotStrengthFactor`. It is
   * min(elastic * k_E, yield * k_y), so each failure mode carries its own
   * temperature dependence and the mode that governs can change with
   * temperature: a cold shell can be buckling-governed and the same shell hot
   * can be yield-governed, or the other way round.
   */
  hotCollapsePressure?: number;
  strengthFactor: number;            // this wall's log-normal strength draw (median 1, sigma_ln 0.07)

  // Runtime state
  isBurst: boolean;                  // Has this component ruptured?
  isCollapse?: boolean;              // True if failure was due to external pressure (collapse)
  burstTime?: number;                // Simulation time when burst occurred
  currentBreakFraction: number;      // 0-1 current break size

  // For pipes: fractional position along length (0-1)
  breakLocation?: number;

  // Elevation of break relative to component bottom (m)
  // Calculated at burst time based on component height and seed
  breakElevation?: number;
  /** Absolute elevation (m) any break in this wall opens at, where the wall is
   *  in one known place on its node (a valve body at a boiler tube's nozzle).
   *  Absent = drawn at random over the node's height. */
  fixedBreakElevation?: number;

  // For HX tube-side: track shell node for differential pressure
  isTubeSide?: boolean;
  shellNodeId?: string;

  // ---- A tube bundle is many walls behind one node (tube-strength.ts). Its
  // tubes fail one at a time, weakest first; `burstPressure` is the weakest
  // tube's until one fails, then the latest failed one's.
  /** Tubes in this bundle. Unset for everything that is a single wall. */
  tubeCount?: number;
  /** Where in the strength distribution this bundle's tubes sit, (0, 1). */
  tubeStrengthOffset?: number;
  /** How many have ruptured. `creepDamage` is then the next one's. */
  tubesFailed?: number;
  /** How many were over their strength on the last accepted step: a tube
   *  after the first fails when it is over on two in a row. */
  tubesOverloaded?: number;

  // Any OTHER boundary nested inside `shellNodeId` rather than facing
  // containment - a coaxial duct's inner liner sits in its annulus exactly the
  // way tubes sit in a shell. Gauge pressure is the differential across this
  // wall and a rupture discharges into the outer node, same as tubes; it is a
  // separate flag only so that "pick a tube to rupture" stays about tubes.
  isNestedBoundary?: boolean;

  // Metal thermal node whose temperature drives creep for THIS boundary.
  // Needed wherever one component owns more than one pressure boundary at
  // different temperatures - a coaxial duct's 750 C inner liner and its
  // annulus-cooled outer shell cannot share `${componentId}-wall`.
  wallNodeId?: string;
  /** The same where that metal is in zones: the hottest of them drives it. */
  wallNodeIds?: string[];

  /** An upright wall in sections (wall-sections.ts), bottom first, each with its
   *  own temperature, strength, creep and, once torn, flap. Heights are m above
   *  the node's floor. `alsoNodeId` is the vessel's lower head, which goes with
   *  the lowest. Replaced, never written into: cloned states share the array. */
  wallSections?: WallSectionState[];
  /** Which of them let go. */
  failedSection?: number;
  /** burstPressure as built, where a creep rupture has overwritten it (Pa). */
  coldBurstPressure?: number;

  // Structural material of the pressure boundary. Sets the Larson-Miller
  // creep constants (see materials.ts): the same duct at 750 C lasts minutes
  // in low-alloy steel and days in Alloy 800H. Undefined = low-alloy steel.
  material?: StructuralMaterial;

  // Cumulative creep damage (time-fraction rule): dD/dt = 1/t_rupture(σ,T)
  // with t_rupture from a Larson-Miller correlation on the stress ratio
  // P/P_burst. Ruptures when it reaches 1. See BurstCheckOperator.
  creepDamage?: number;

  // ---- The wall this boundary is made of, for the opening model below.
  // Only set where the factory could actually size a wall; a component with
  // no geometry keeps the old overpressure interpolation.
  /** Pressure-boundary wall thickness (m). */
  wallThickness?: number;
  /** Inner diameter (m). */
  wallInnerDiameter?: number;
  /** Length (m) of the wall, which is how long a tear in it can run. */
  wallLength?: number;

  /** The wall's length runs up and down (a tank or vessel), so a tear along
   *  it spans a range of levels. False for anything that lies flat. */
  wallIsVertical?: boolean;

  // ---- The running tear (see burst-operator.ts openTear). Where its two
  // tips are, in metres along the wall from its start (the bottom, for an
  // upright one). Undefined until the wall splits. Only ever moves apart.
  tearStart?: number;
  tearEnd?: number;

  // ---- Flap opening (see burst-operator.ts openTear)
  // A rupture does not open its hole instantly: the torn wall is a hinged
  // flap of steel with mass, pushed out by the pressure and resisted by the
  // plastic hinge at its root. Integrating that is what lets the break size
  // depend on how fast the node vents - a liquid-full node relieves in a few
  // litres of expansion and the hinge arrests the flap part-open, while a gas
  // node holds the pressure up and the flap swings all the way.
  /** Flap rotation (rad) at its hinge. Monotonic - steel does not unbend. */
  flapAngle?: number;
  /** Flap angular rate (rad/s). Never negative: a plastic hinge absorbs the
   *  swing rather than springing back. */
  flapRate?: number;
  /** The step length (s) the tear and its flap want, so the solver can resolve the
   *  opening instead of stepping straight over it. Sub-millisecond for a thin
   *  wall at high pressure; see RK45Solver.refineForRuptureCandidates. */
  flapStepHint?: number;

  // A pressure-driven failure that has tripped the threshold ONCE but is not
  // committed yet. Rupture is irreversible, so it must not be decided from a
  // single accepted step: a stiff liquid-full node answers a tiny mass-balance
  // residual with a huge pressure excursion (dP/dm there is bar-per-kilogram),
  // and such a step can be accepted and then gone on the next one. The
  // criterion therefore has to survive a REFINED step - see BurstCheckOperator,
  // which commits only when the overpressure is still there at a smaller dt,
  // and clears the candidate loudly when it is not.
  ruptureCandidate?: {
    pressure: number;       // Pa - gauge (or -gauge for a collapse) at first trip
    threshold: number;      // Pa
    isCollapse: boolean;
    dt: number;             // s - the step that first tripped it
    time: number;           // s - sim time of that step
    tries: number;          // refined steps seen since (bounded, so it cannot stick)
  };

  // Lagged wall temperature for creep (K). Walls are tonnes of steel behind
  // a film resistance: they track LIQUID contact within ~minutes but a hot
  // GAS transient (an H2 deflagration's ~2000 K flame) barely warms them.
  // First-order lag toward the fluid temperature, integrated per accepted
  // step; components with a real metal thermal node (-tubes, -lowerhead)
  // read it directly instead.
  wallTemperature?: number;
  /**
   * Fraction of its room-temperature strength this wall has at
   * `wallTemperature`, written every accepted step by BurstCheckOperator.
   *
   * burstPressure and collapsePressure are both built on a ROOM-TEMPERATURE
   * ultimate strength, so this is what makes a hot wall actually weaker:
   * the thresholds the failure checks compare against are these times this
   * factor (effectiveThreshold() in burst-operator.ts). 1 when cold.
   */
  hotStrengthFactor?: number;
  /**
   * True when this boundary's tension is carried by reinforcing bar in
   * concrete (a building with steelForm 'rebar') rather than by the plate or
   * forging of `material`. Rebar has its own hot-strength curve, and no
   * MATERIALS entry to hang it on.
   */
  wallIsRebar?: boolean;
  /**
   * Buildings with faces of differing thickness: which face gives way first
   * ('roof', 'north', 'shell', ...). The burst pressure is a minimum over
   * faces, and on a real structure one face usually decides it - naming it is
   * the difference between "the building burst" and "the ceiling slab went".
   */
  burstFace?: string;
  /**
   * Faces that border ANOTHER MODELLED VOLUME rather than this node's
   * container: the slab between two rooms of one building.
   *
   * They cannot go through `burstPressure`, because that is compared against
   * the container - the outdoors, for an uncontained building - while a shared
   * slab carries only the DIFFERENCE between the volumes either side of it.
   * Two rooms at 2.0 and 1.9 bar would fail their slab at a 1.0 bar load when
   * it is carrying 0.1. So each is judged on its own differential, and when it
   * gives way it opens between the two rooms rather than to the outdoors.
   *
   * Declared once, by the room below, so a pair do not each fail half a slab.
   */
  neighbourFaces?: Array<{
    name: string;
    neighbourNodeId: string;
    /** Pa - the net load this face gives way at, either way, before the
     *  temperature derating applied live (hotStrengthFactor). Net of
     *  `ownWeight`: the gas has to lift the slab before it can break it
     *  upward, and has its help breaking it downward. */
    threshold: number;
    /** Pa - the slab's weight per unit area, pressing it toward THIS room,
     *  which is the one below. Hot steel weakens and weight does not, so it is
     *  kept apart from the threshold rather than folded into it. */
    ownWeight: number;
    /** m2 - the opening it leaves when it goes. */
    area: number;
    /** Where the steel that carries it is, if the slab has temperatures of its
     *  own: between the middles of two of its layers, `share` of the way from
     *  the first, `depth` m from the face on this room's side. Otherwise it
     *  weakens with the room's walls. */
    bars?: { layers: [string, string]; share: number; depth: number };
    /** It is a pool's cover: it falls on the rack and lets the fuel see out (dropPoolCover). */
    poolCover?: true;
    /** Share used up of how long that steel holds this load as hot as it has
     *  been (Larson-Miller): it goes at 1. Only counted with `bars`. */
    creepDamage?: number;
    failed?: boolean;
    /** How it went: when (s), whether it was pushed TOWARD the neighbour
     *  or in on this room, by the gas and its own weight together, and the
     *  size of the pressure differential across it (Pa). Read only by the views, which draw it. */
    failure?: { time: number; towardNeighbour: boolean; differential: number };
  }>;
  isCreepRupture?: boolean;          // True if the failure was creep-driven
  /** This boundary is a vessel's lower head (operators/lower-head.ts). Its
   *  hole is what the melt has made of it; no pressure check applies, that is
   *  the vessel wall's own business. `tubeCount`, `tubesFailed` and
   *  `tubeStrengthOffset` count its penetrations. */
  isLowerHead?: boolean;
  /** Outside diameter of one of those (m). */
  penetrationDiameter?: number;
  // True once the vessel lower head has melted through (corium attack).
  isMeltThrough?: boolean;
  // Buildings only: the MCCI ablation front has eaten through the basemat
  // (fired once, from BurstCheckOperator). No gas break is opened - the
  // hole is plugged with melt - but the event is the "china syndrome"
  // ground-contamination consequence.
  basematMeltThrough?: boolean;

  // Vertical extent of the opening (m). A break is normally a hole with no
  // meaningful height, but a scripted one can be a tear (a cracked pool
  // liner), and a tall opening is what makes the draw crossfade from liquid
  // to vapour as the level sweeps past it instead of stepping. Copied onto
  // the break connection's fromOpeningHeight; see drawCompositionAt.
  breakOpeningHeight?: number;

  // True when the break was OPENED BY A SCENARIO rather than found by the
  // pressure/creep checks - an earthquake tearing a liner that was never
  // over its rating. Everything downstream (the break connection, the flow,
  // the drawing, the surface-water path) is identical; only the wording of
  // the event differs, because "ruptured at 0.0 bar differential" is a lie.
  isScripted?: boolean;

  // Random seed for deterministic break size variation
  breakSizeSeed: number;
}

/**
 * Configuration for burst mechanics.
 */
export interface BurstConfig {
  minBreakFraction: number;          // Break size at burst pressure (default 0.01 = 1%)
  maxBreakFraction: number;          // Maximum break size (default 1.0 = 100%)
  fullBreakOverpressure: number;     // Overpressure ratio for max break (default 0.5 = 1.5x)
  breakSizeRandomness: number;       // Random variation factor (default 0.3 = ±30%)
  breakDischargeCoeff: number;       // Discharge coefficient (default 0.62)
}

export const DEFAULT_BURST_CONFIG: BurstConfig = {
  minBreakFraction: 0.01,            // 1% at burst pressure
  maxBreakFraction: 1.0,             // Can reach full guillotine break
  fullBreakOverpressure: 0.5,        // 100% break at 1.5x burst pressure
  breakSizeRandomness: 0.3,          // ±30% random variation
  breakDischargeCoeff: 0.62,         // Sharp-edged orifice
};

/**
 * Tracks mass/energy released to atmosphere from LOCAs.
 */
export interface AtmosphereRelease {
  totalMass: number;                 // kg released
  totalEnergy: number;               // J released
  steamMass: number;                 // kg of steam released
  liquidMass: number;                // kg of liquid released
}

export interface StarvedOxidant {
  /** What the pool gains, mol/s, mean over the step. */
  change: number;
  /** What uses it, and what share of it each gets: a cladding node, or a
   *  steel node's face (`face`, its convection connection). */
  users: Array<{ id: string; share: number; face?: string }>;
}
