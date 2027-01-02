/**
 * The physics a plant is simulated with: every operator, in the order they act.
 * The game and the tests both build their solver here, so what the tests show
 * is what the game does.
 */
import { TripLogicOperator } from '../trip-logic';
import { BuildingLeakOperator } from '../building-leakage';
import { ExhaustFilterOperator } from '../building-exhaust';
import { LiquidLimitsOperator } from './liquid-limits';
import { DetonationWatchOperator } from './detonation';
import type { RK45Solver } from '../rk45-solver';
import { ElectricalOperator } from '../electrical';
import { BurstCheckOperator } from './burst-operator';
import { HydrogenCombustionRateOperator } from './combustion';
import { ControlSystemOperator } from './control-system';
import { CoriumRelocationRateOperator } from './corium';
import { DiffusionFlameRateOperator } from './diffusion-flame';
import { FuelPoolSpreadingRateOperator } from './fuel-pool';
import { GraphiteOxidationRateOperator } from './graphite-oxidation';
import { McciRateOperator } from './mcci';
import { ExchangerProfileOperator } from './sectioned-exchanger';
import { OtsgLedgerCheckOperator, OtsgPartitionConstraintOperator, OtsgRateOperator } from './otsg-operator';
import { PathDiffusionRateOperator } from './path-diffusion';
import { PebbleSpillRateOperator } from './pebble-spill';
import { SpillBedRateOperator } from './spill-bed';
import {
  ChokedFlowDisplayOperator, CladdingOxidationRateOperator, ConductionRateOperator,
  ConvectionRateOperator, FissionProductReleaseOperator, FlowDynamicsConstraintOperator,
  FlowMomentumRateOperator, FlowRateOperator, FluidStateConstraintOperator,
  HeatGenerationRateOperator, NeutronicsRateOperator, PumpSpeedRateOperator,
  TurbineCondenserRateOperator,
} from './rate-operators';
import { RodCollapseOperator } from './rod-collapse';
import { AerosolSizeOperator } from './aerosol';
import { CorePlateOperator } from './core-plate';
import { ReleaseLogOperator } from '../release-log';
import { SteelOxidationRateOperator } from './steel-oxidation';
import { RecombinerRateOperator } from './recombiner';
import { SurfaceWaterConstraintOperator, SurfaceWaterRateOperator } from './surface-water';

export function addStandardOperators(solver: RK45Solver): void {
  // Add rate operators (compute derivatives)
  solver.addRateOperator(new FlowMomentumRateOperator()); // Flow momentum (dṁ/dt)
  solver.addRateOperator(new OtsgRateOperator()); // moving-boundary OTSG - MUST precede FlowRate (draw-enthalpy cache)
  solver.addRateOperator(new FlowRateOperator());          // Mass/energy transport
  solver.addRateOperator(new PathDiffusionRateOperator()); // molecular diffusion + conduction along a path, the floor under advection
  // One object, registered in both lists: it supplies the precursor rate
  // AND pins the prompt-jump power algebraically (see its applyConstraints),
  // and both halves need the same reactivity model.
  const neutronics = new NeutronicsRateOperator();
  solver.addRateOperator(neutronics);
  solver.addRateOperator(new HeatGenerationRateOperator());
  solver.addRateOperator(new ConductionRateOperator());
  solver.addRateOperator(new ConvectionRateOperator());
  solver.addRateOperator(new CladdingOxidationRateOperator()); // Zr-steam oxidation + H2 generation
  solver.addRateOperator(new SteelOxidationRateOperator()); // hot steel rusting in steam or air -> H2, heat
  solver.addRateOperator(new GraphiteOxidationRateOperator()); // graphite air/steam attack -> CO, H2, heat
  const combustion = new HydrogenCombustionRateOperator();
  solver.addRateOperator(combustion); // H2 deflagration when flammable + ignited
  solver.addRateOperator(new RecombinerRateOperator()); // passive catalytic H2 and CO removal
  solver.addRateOperator(new CoriumRelocationRateOperator()); // molten fuel/clad slumps to the lower head
  solver.addRateOperator(new McciRateOperator()); // ex-vessel corium attacks the concrete basemat
  solver.addRateOperator(new PebbleSpillRateOperator()); // pebbles drain out of a broken bed onto a heap
  solver.addRateOperator(new SpillBedRateOperator()); // salt or metal on the floor cools
  solver.addRateOperator(new FuelPoolSpreadingRateOperator()); // spilled liquid fuel creeps over its floor
  solver.addRateOperator(new DiffusionFlameRateOperator()); // a fuel pool burning as a diffusion flame
  solver.addRateOperator(new FissionProductReleaseOperator()); // Overheated fuel releases Xe/CsI
  solver.addRateOperator(new TurbineCondenserRateOperator());

  // Add pump speed rate operator (integrates pump ramp-up/coast-down)
  solver.addRateOperator(new PumpSpeedRateOperator());
  solver.addRateOperator(new SurfaceWaterRateOperator());

  // Add constraint operators (enforce thermodynamic consistency)
  solver.addConstraintOperator(new FluidStateConstraintOperator());
  solver.addConstraintOperator(new OtsgPartitionConstraintOperator()); // boiler tubes: partition-owned pressure overwrites the uniform read
  solver.addConstraintOperator(new ExchangerProfileOperator()); // sectioned exchangers: what each stream leaves at
  // After FluidState/OtsgPartition: pinning N reads reactivity, which reads
  // coolant temperature and density, which those two have just made
  // consistent with the stage's (m, U, V).
  solver.addConstraintOperator(neutronics);
  solver.addConstraintOperator(new BurstCheckOperator()); // Check for component ruptures
  solver.addConstraintOperator(new RodCollapseOperator()); // fuel rods come down as rubble
  solver.addConstraintOperator(new CorePlateOperator()); // ...and through the plate they stood on
  solver.addConstraintOperator(new AerosolSizeOperator()); // airborne aerosol settles out and clumps; a cloud that lost its particle count gets one back
  solver.addConstraintOperator(new ExhaustFilterOperator());
  solver.addConstraintOperator(new LiquidLimitsOperator());
  solver.addConstraintOperator(new BuildingLeakOperator()); // after BurstCheck: how hot the walls are
  solver.addConstraintOperator(new DetonationWatchOperator(combustion)); // Says when a flame would detonate (postAccept)
  solver.addConstraintOperator(new FlowDynamicsConstraintOperator()); // Only computes steady-state for display
  solver.addConstraintOperator(new ChokedFlowDisplayOperator()); // Sets conn.isChoked for debug display
  // Electrical network (postAccept): which loads have power. Ahead of the
  // control system so a cabinet that just lost its supply does not scan.
  solver.addConstraintOperator(new ElectricalOperator());
  solver.addConstraintOperator(new TripLogicOperator()); // safety systems' starts and stops (postAccept)
  solver.addConstraintOperator(new ControlSystemOperator()); // Auto-tuned process controllers (finalOnly)
  solver.addConstraintOperator(new SurfaceWaterConstraintOperator());
  solver.addConstraintOperator(new ReleaseLogOperator()); // what left, when and from where (only when asked for)
  solver.addConstraintOperator(new OtsgLedgerCheckOperator()); // OTSG economizer ledger vs the wall (finalOnly)
}
