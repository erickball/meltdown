/**
 * What the aerosol does while it is airborne: it settles out, and it clumps.
 *
 * The physics is aerosol.ts; this is where it meets the plant. Every vapour
 * space carrying fission-product aerosol (the classes of GasComposition:
 * I, Cs, Te, ...) carries the count of particles it is divided into
 * (GasComposition.AeroN), and those two say how big the particles are. The
 * classes share the one cloud and the one count, so they settle in the same
 * proportion (aerosol.ts says what that costs). From the size:
 *
 *  - SETTLING takes mass out onto whatever is below - floor, water surface,
 *    the rest of a vessel - at the Stokes velocity of the cloud, and takes
 *    the count with it, more slowly, because the big end of the distribution
 *    holds most of the mass and little of the number. All of it is booked,
 *    class by class, to FlowNode.deposited, where plate-out has always gone,
 *    so aerosol that falls into a pool is held as deposited, not dissolved.
 *  - AGGLOMERATION takes the count down and leaves the mass alone. That one
 *    is integrated in closed form once per accepted step, not handed to the
 *    solver as a rate (AerosolSizeOperator below, and aerosol.ts/clumped):
 *    its timescale in a dense cloud is milliseconds.
 *
 * Together they replace the flat 1.1 mm/s that stood here before, which was
 * the settling velocity of a 3 um particle and was applied to a containment
 * holding a kilogram of aerosol and to one holding a milligram alike. Now a
 * dense cloud coarsens in minutes and rains out, a thin one stays submicron
 * and hangs for hours, and a freshly released one starts at neither.
 *
 * PHORESIS takes mass onto every wall the space is losing heat to, at a
 *    rate set by how much heat and how much steam that wall is taking
 *    (aerosol.ts, and coldWallFluxes in rate-operators.ts). In a containment
 *    whose walls are condensing this is comparable to settling, and unlike
 *    settling it barely depends on particle size, so it keeps working on the
 *    submicron cloud that settling has no grip on.
 *
 * WHAT IS NOT HERE YET: sprays, pool scrubbing, turbulent deposition,
 * resuspension, and any dependence of a filter's efficiency on size.
 * Deposited aerosol stays deposited.
 */
import type { SimulationState } from '../types';
import type { ConstraintOperator, RateOperator, StateRates } from '../rk45-solver';
import { createZeroRates } from '../rk45-solver';
import { emptyGasComposition, FP_CLASSES, GAS_PROPERTIES } from '../gas-properties';
import { nodeGasVolume } from '../mixture-properties';
import {
  AEROSOL_SOURCE_DIAMETER, aerosolMass, aerosolRates, clumped, coagulationKernel,
  countMedianDiameter, hasParticles, meanFreePath, ncgMolecule, PARTICLES_PER_MOL,
  particleMass, seedAerosolCount, type WallFluxes,
} from '../aerosol';
import { coldWallFluxes, makeConvectionNodeProps, vaporPropsFor } from './rate-operators';
import type { ConvectionConnection } from '../types';
import type { ConvectionNodeProps } from './rate-operators';

export class AerosolRateOperator implements RateOperator {
  name = 'Aerosol';

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    // The convection surfaces of each node, for the phoretic terms below.
    // Built once, and only for the nodes that have a cloud to deposit, since
    // re-running the wall correlations is the expensive half of this
    // operator and most of a plant's surfaces face nothing airborne.
    let walls: Map<string, ConvectionConnection[]> | undefined;
    let cache: ConvectionNodeProps | undefined;

    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue; // the atmosphere is tracked as environmentalRelease
      // In a vessel of two regions the aerosol that is airborne is the UPPER
      // region's: what the lower one holds is in the water, and settling has
      // nothing left to do to it. So the RATE is taken from that region's own
      // inventory - but booked against the node's totals, like every other
      // operator that touches gas, and NOT as a region delta (dUpper). The
      // integrator clamps a species' removal to what the node started the
      // step with and does not clamp a region delta, so in a violent
      // transient the two disagree, the lower region comes out owing gas it
      // does not have, and a level solve that has to forgive that collapses
      // a region and moves water with it (solveLayers, ranOut). Each solve
      // re-partitions the gas between the regions anyway, so a node-level
      // loss lands where it belongs within the step.
      const layers = node.layers;
      const space = layers?.both?.upper ?? node;
      const ncg = layers ? layers.upper.gas : node.fluid.ncg;
      if (!ncg) continue;
      const massKg = aerosolMass(ncg);
      if (!(massKg > 0)) continue;
      // FEWER THAN ONE PARTICLE IN THE SPACE IS NOT A CLOUD. The count is
      // nine orders smaller than the mass it rides with, so at the bottom of
      // the floating-point range - a node being emptied, where every species
      // decays toward zero - it runs out first, and a mass divided by almost
      // no particles reads back as millimetre "particles" falling at
      // kilometres a second. Below one whole particle, or below one
      // particle's worth of mass, there is nothing here to settle;
      // AerosolSizeOperator gives such a space a size again between stages.
      const count = ncg.AeroN;
      if (!hasParticles(ncg) || !(massKg >= particleMass(AEROSOL_SOURCE_DIAMETER))) continue;
      // No vapour space means nothing is airborne here: what is booked as gas
      // is in the water, waiting for a pocket to open. It does not settle. (Nor
      // in the speck a trace of gas squeezes open in a full node, which would
      // empty onto the node's whole floor in microseconds.)
      if (!layers && node.fluid.phase === 'liquid') continue;
      const gasVolume = layers ? layers.at.upper.V : nodeGasVolume(node);
      if (!(gasVolume > 0)) continue;

      // The floor it falls onto is the node's own cross-section, whether what
      // is below is the floor, the water, or the rest of the vessel
      const height = node.height && node.height > 0 ? node.height : Math.cbrt(node.volume);
      const props = vaporPropsFor(space);
      if (!walls) {
        walls = new Map();
        cache = makeConvectionNodeProps(state);
        for (const conn of state.convectionConnections) {
          const at = walls.get(conn.flowNodeId);
          if (at) at.push(conn); else walls.set(conn.flowNodeId, [conn]);
        }
      }
      const surfaces = walls.get(id);
      let wallFluxes: WallFluxes | undefined;
      if (surfaces) {
        const flux = coldWallFluxes(state, node, space, surfaces, cache!);
        if (flux.sensible > 0 || flux.condensing > 0) {
          const gas = props.nSteam + props.nNcg;
          const molecule = ncgMolecule(ncg);
          wallFluxes = {
            sensible: flux.sensible, condensing: flux.condensing,
            kGas: props.k, rhoGas: props.rho_g,
            xNcg: gas > 0 ? props.nNcg / gas : 0,
            mNcg: molecule.mass, sigmaNcg: molecule.diameter,
          };
        }
      }
      const r = aerosolRates(
        massKg, count * PARTICLES_PER_MOL, gasVolume, node.volume / height,
        space.fluid.temperature, space.fluid.pressure, props.mu, props.M, wallFluxes);

      const nodeRates = rates.flowNodes.get(id) || { dMass: 0, dEnergy: 0 };
      if (!nodeRates.dNcg) nodeRates.dNcg = emptyGasComposition();
      // One cloud: every class leaves at the same fractional rate, which is
      // the rate the shared size says the mass falls at.
      if (!nodeRates.dDeposited) nodeRates.dDeposited = emptyGasComposition();
      // AEROSOL THAT LEAVES TAKES ITS ENERGY WITH IT. The equation of state
      // prices every mole in the composition as gas (solveMixtureState, over
      // totalMoles), aerosol included - so moles taken out of it while the
      // node's energy stays put leave the same energy in fewer moles and
      // heat the node for nothing. At the rates settling alone reaches that
      // is a slow drift; a condensing wall can take 5% of the cloud a
      // second, and in a small node holding kilograms of aerosol it runs the
      // temperature away. What goes out is what the release operator put in
      // when it released those moles, n Cv T at the space's own temperature,
      // and it goes nowhere: deposited aerosol is outside the node's
      // thermodynamic books, which is where the surface it landed on is too.
      let energyOut = 0;
      for (const c of FP_CLASSES) {
        const settled = ncg[c] * r.massLoss;
        if (!(settled > 0)) continue;
        nodeRates.dNcg[c] -= settled;
        nodeRates.dDeposited[c] += settled;
        energyOut += settled * GAS_PROPERTIES[c].cv;
      }
      const left = count * r.numberLoss;
      nodeRates.dNcg.AeroN -= left;
      energyOut += left * GAS_PROPERTIES.AeroN.cv;
      nodeRates.dEnergy -= energyOut * space.fluid.temperature;
      rates.flowNodes.set(id, nodeRates);
    }

    return rates;
  }
}

/** kg of airborne aerosol above which losing its size is worth a word. */
const WORTH_SAYING = 1e-6;

/**
 * Once per accepted step: the clumping, and a size for any cloud that has
 * lost one.
 *
 * CLUMPING is integrated here, in closed form over the step (aerosol.ts,
 * `clumped`), instead of as a rate the solver has to follow. It conserves
 * mass exactly - it only moves the count - so operator-splitting it costs
 * nothing in the books, and it buys stability at the one place the rate form
 * cannot give it: a dense cloud coagulates in milliseconds.
 *
 * A SIZE. Aerosol with fewer than one whole particle counted beside it has no
 * size, and there are three ways to get there: a plant set up with aerosol in
 * a space, a save from before the count existed (both handled where they
 * arise, by seedAerosolCount), and the bottom of the floating-point range, as
 * a node is emptied and every species it holds decays toward zero. Such a
 * space is read as holding freshly released aerosol, the finest this model
 * makes: it settles as slowly as anything here can, which is the conservative
 * reading of "we no longer know". A space holding a milligram or more of it
 * says so once, because then something really did put aerosol somewhere
 * without saying how big it was; below that the reset cannot matter to
 * anything (the whole inventory of a 1 GW core is ~65 kg), and a node whose
 * gas is being emptied in a violent transient reaches it routinely.
 */
export class AerosolSizeOperator implements ConstraintOperator {
  name = 'AerosolSize';
  postAcceptOnly = true;
  private told = new Set<string>();

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue;
      // As in the rate operator, the cloud in a vessel of two regions is the
      // upper region's. This runs on an accepted state, so it writes what it
      // works out rather than handing over a rate: the region and the node's
      // totals both, by the same amount, which leaves the lower region (the
      // rest of the total) holding what it held. layers.both's two nodes are
      // derived views that the next level solve rewrites from these, so
      // writing them here would be writing to the output of a solve.
      const layers = node.layers;
      const space = layers?.both?.upper ?? node;
      const gas = layers ? layers.upper.gas : node.fluid.ncg;
      if (!gas) continue;
      const massKg = aerosolMass(gas);
      if (!(massKg > 0)) continue;

      if (!hasParticles(gas)) {
        if (massKg > WORTH_SAYING && !this.told.has(id)) {
          this.told.add(id);
          console.warn(
            `[Aerosol] '${id}' holds ${(massKg * 1e3).toExponential(3)} g of aerosol with no count of ` +
            `particles, so it had no size. Reading it as freshly released ` +
            `(${(AEROSOL_SOURCE_DIAMETER * 1e6).toFixed(2)} um). Whatever put it there should book ` +
            `its count too: AEROSOL_MOL_PER_KG mol of particles per kg.`);
        }
        const was = gas.AeroN;
        seedAerosolCount(gas);
        if (layers && node.fluid.ncg) node.fluid.ncg.AeroN += gas.AeroN - was;
        continue;
      }

      const gasVolume = layers ? layers.at.upper.V : nodeGasVolume(node);
      if (dt === undefined || !(dt > 0) || !(gasVolume > 0)) continue;
      const particles = gas.AeroN * PARTICLES_PER_MOL;
      const dg = countMedianDiameter(massKg, particles);
      const props = vaporPropsFor(space);
      const lambda = meanFreePath(space.fluid.temperature, space.fluid.pressure, props.mu, props.M);
      const kernel = coagulationKernel(dg, lambda, props.mu, space.fluid.temperature);
      const left = clumped(particles / gasVolume, kernel, dt) * gasVolume / PARTICLES_PER_MOL;
      const stuck = gas.AeroN - left; // mol of particles that became other particles
      gas.AeroN = left;
      if (layers && node.fluid.ncg) node.fluid.ncg.AeroN -= stuck;
    }
    return state;
  }
}
