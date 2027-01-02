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
 *  - AGGLOMERATION takes the count down and leaves the mass alone.
 *  - PHORESIS takes mass onto every wall the space is losing heat to, at a
 *    rate set by how much heat and how much steam that wall is taking
 *    (aerosol.ts, and coldWallFluxes in rate-operators.ts). In a containment
 *    whose walls are condensing this is comparable to settling, and unlike
 *    settling it barely depends on particle size, so it keeps working on the
 *    submicron cloud that settling has no grip on.
 *
 * Both are integrated in closed form once per accepted step, not handed to the
 * solver as rates: a dense cloud clumps in milliseconds, and a cloud in the last
 * litre of gas over a full vessel is on the water in microseconds. As a rate,
 * settling took the integrator's stages past zero and back, and their weighted
 * sum left more than it started with: a refilled BWR core level holding a
 * millionth of a mol came out of a 1 us step with 931 kg of aerosol, at 400 bar.
 *
 * Together they replace the flat 1.1 mm/s that stood here before, which was
 * the settling velocity of a 3 um particle and was applied to a containment
 * holding a kilogram of aerosol and to one holding a milligram alike. Now a
 * dense cloud coarsens in minutes and rains out, a thin one stays submicron
 * and hangs for hours, and a freshly released one starts at neither.
 *
 *  - WASHOUT by a spray falling through the space takes mass and count onto
 *    the drops, which land in the water below and are booked with everything
 *    else that has settled. A spray is a line that says what size drops its
 *    nozzles make (spraysInto, below).
 *
 * One more removal mechanism is not here but next door: a line discharging
 * under a water level loses most of its aerosol to the pool it bubbles
 * through (ventInto, below, and the scrubbing section of aerosol.ts). That
 * one acts on gas in transit rather than on gas sitting in a room, so it is
 * applied where the advection is, beside the filters, in rate-operators.ts.
 *
 * WHAT IS NOT HERE YET: turbulent deposition, resuspension, and any
 * dependence of a filter's efficiency on size. Deposited aerosol stays
 * deposited.
 */
import type { ConvectionConnection, FlowConnection, FlowNode, SimulationState } from '../types';
import type { ConstraintOperator } from '../rk45-solver';
import {
  ALL_GAS_SPECIES, emptyGasComposition, FP_CLASSES, GAS_PROPERTIES, R_GAS, type GasComposition,
} from '../gas-properties';
import { nodeGasVolume } from '../mixture-properties';
import {
  AEROSOL_SOURCE_DIAMETER, aerosolMass, aerosolRates, clumped, coagulationKernel,
  countMedianDiameter, hasParticles, meanFreePath, ncgMolecule, PARTICLES_PER_MOL,
  particleMass, seedAerosolCount, bubbleDiameter, type PoolVent, type SprayFlux, type WallFluxes,
} from '../aerosol';
import {
  coldWallFluxes, makeConvectionNodeProps, vaporPropsFor, type ConvectionNodeProps,
} from './rate-operators';
import { nodeVoidProfile, openingAboveLevel } from './phase-profile';
import { coolantOf } from '../coolant';

/** kg of airborne aerosol above which losing its size is worth a word. */
const WORTH_SAYING = 1e-6;

/**
 * Once per accepted step: the settling, the clumping, and a size for any cloud
 * that has lost one.
 *
 * SETTLING leaves the share exp(-rate dt) of the cloud airborne, at the rate the
 * step found it with. FEWER THAN ONE PARTICLE IN THE SPACE IS NOT A CLOUD,
 * though: the count is nine orders smaller than the mass it rides with, so as a
 * node is emptied it runs out first, and a mass divided by almost no particles
 * reads back as millimetre "particles" falling at kilometres a second. Nor does
 * anything settle where there is no vapour space: what is booked as gas there is
 * in the water, waiting for a pocket to open.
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
/**
 * The sprays falling into a node's vapour space: every line ending in spray
 * nozzles (FlowConnection.from/toDropDiameter) that is DELIVERING water to
 * this node, above its level.
 *
 * A line with no nozzle size on the end that is receiving is not a spray: its
 * water runs down the wall or falls as a stream, neither of which sweeps the
 * gas, and crediting a plain open pipe with washout would hand every leak a
 * spray system. The flow has to be LIQUID as well - a line that has flashed
 * is passing steam through its nozzles and not making drops of the size it
 * was built for.
 *
 * The drops fall from the nozzle to the water standing below, so the fall
 * distance is the nozzle's height over the level, and a nozzle the level has
 * come up to sprays only with the part of it still in the gas.
 */
/**
 * The pool a connection discharges into, if it opens under water: the
 * bubbles it makes, how far they climb, and how much of each one the pool
 * takes away as it equilibrates. `undefined` where the opening is dry.
 *
 * The opening's submerged SHARE comes back with it, because an opening
 * straddling the level sends part of its gas over the top unscrubbed, the
 * same split `arrivesAbove` makes for everything else that crosses a level.
 */
export function ventInto(
  conn: FlowConnection, receiver: FlowNode, receiverAtFrom: boolean,
  ncg: GasComposition, TGas: number, M: number, mu: number,
): { vent: PoolVent; share: number } | undefined {
  const elevation = (receiverAtFrom ? conn.fromElevation : conn.toElevation) ?? 0;
  const opening = (receiverAtFrom ? conn.fromOpeningHeight : conn.toOpeningHeight) ?? 0;
  const share = 1 - openingAboveLevel(receiver, elevation, opening > 0 ? opening : conn.hydraulicDiameter);
  if (!(share > 0)) return undefined;
  const depth = nodeVoidProfile(receiver).level - elevation;
  if (!(depth > 0)) return undefined;

  // The pool is the water, which in a vessel that carries a level is the
  // lower region's and not the node average's.
  const pool = receiver.layers?.at.lower.state?.temperature ?? receiver.fluid.temperature;
  const coolant = coolantOf(receiver);
  const rhoLiquid = coolant.saturatedLiquidDensity(pool);
  const sigma = coolant.surfaceTension(pool);
  const pressure = receiver.fluid.pressure + rhoLiquid * 9.81 * depth;

  // WHAT THE POOL TAKES OFF THE BUBBLE AS IT EQUILIBRATES. The bubble
  // leaves at the pool's temperature holding only the steam saturation
  // allows; everything else condenses onto the inside of its own wall,
  // which sweeps inward past the particles. The share of the volume that
  // goes is the share of the particles collected. A pool already boiling at
  // this depth takes no steam at all, and then only the cooling shrinks the
  // bubble - or nothing does, if the gas arrives colder than the water.
  const saturation = coolant.saturationPressure(pool);
  let steam = 0, other = 0;
  for (const species of ALL_GAS_SPECIES) {
    if (species === 'H2O') steam += ncg[species]; else other += ncg[species];
  }
  const moles = steam + other;
  if (!(moles > 0) || !(TGas > 0)) return undefined;
  const left = pressure > saturation ? other * saturation / (pressure - saturation) : steam;
  const shrink = 1 - ((left + other) * pool) / (moles * TGas);

  const orifice = ((receiverAtFrom ? conn.fromHoleDiameter : conn.toHoleDiameter) || conn.hydraulicDiameter);
  const rhoGas = pressure * M / (R_GAS * pool);
  return {
    share,
    vent: {
      depth, shrink, pressure, rhoLiquid, sigma, rhoGas, mu,
      bubble: bubbleDiameter(orifice, sigma, rhoLiquid, rhoGas),
      muLiquid: coolant.liquidViscosity(pool),
      T: pool,
      lambda: meanFreePath(pool, pressure, mu, M),
    },
  };
}

function spraysInto(
  state: SimulationState, node: FlowNode, rhoGas: number, lines: readonly FlowConnection[],
): SprayFlux[] | undefined {
  let sprays: SprayFlux[] | undefined;
  for (const conn of lines) {
    const W = conn.massFlowRate;
    if (!W) continue;
    const into = W > 0 ? conn.toNodeId === node.id : conn.fromNodeId === node.id;
    if (!into) continue;
    const dropDiameter = (W > 0 ? conn.toDropDiameter : conn.fromDropDiameter) ?? 0;
    if (!(dropDiameter > 0)) continue;
    const elevation = (W > 0 ? conn.toElevation : conn.fromElevation) ?? 0;
    const opening = (W > 0 ? conn.toOpeningHeight : conn.fromOpeningHeight) ?? 0;
    const above = openingAboveLevel(node, elevation, opening > 0 ? opening : conn.hydraulicDiameter);
    if (!(above > 0)) continue;
    // How much of what is coming is WATER: the share of the offtake at the
    // far end that stands under the level there, which is how every draw in
    // this model is split between the phases. A spray line taking suction
    // from a full tank is all water; one whose tank has drained is passing
    // gas through its nozzles and making no drops at all. (The flow's own
    // phase label is no use here - a suction a little way under a surface
    // pulls some steam with it and is called a mixture, while still being
    // the water a spray is made of.)
    const source = state.flowNodes.get(W > 0 ? conn.fromNodeId : conn.toNodeId);
    if (!source) continue;
    const outlet = (W > 0 ? conn.fromElevation : conn.toElevation) ?? 0;
    const mouth = (W > 0 ? conn.fromOpeningHeight : conn.toOpeningHeight) ?? 0;
    const water = 1 - openingAboveLevel(source, outlet, mouth > 0 ? mouth : conn.hydraulicDiameter);
    if (!(water > 0)) continue;
    // The same level openingAboveLevel just read, so that a nozzle it calls
    // submerged cannot also be given something to fall through
    const p = nodeVoidProfile(node);
    const fallHeight = Math.min(p.height, Math.max(0, elevation)) - p.level;
    if (!(fallHeight > 0)) continue;
    // The drops are the SOURCE's liquid, at its temperature: what is falling
    // is what was sent, not what the room it lands in is made of.
    const rhoDrop = coolantOf(source).saturatedLiquidDensity(source.fluid.temperature);
    (sprays ??= []).push({
      flow: Math.abs(W) * water * above / rhoDrop, fallHeight, dropDiameter, rhoGas, rhoDrop,
    });
  }
  return sprays;
}

export class AerosolSizeOperator implements ConstraintOperator {
  name = 'AerosolSize';
  postAcceptOnly = true;
  private told = new Set<string>();

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    // The convection surfaces of each node, for the phoretic terms below.
    // Built once, and only for the nodes that have a cloud to deposit, since
    // re-running the wall correlations is the expensive half of this
    // operator and most of a plant's surfaces face nothing airborne.
    let walls: Map<string, ConvectionConnection[]> | undefined;
    let cache: ConvectionNodeProps | undefined;
    // The lines with spray nozzles on an end, which in most plants is none
    // of them: found once, so that a node with a cloud in a plant with no
    // spray system costs one empty array instead of a scan.
    const lines = state.flowConnections.filter(c => (c.fromDropDiameter ?? 0) > 0 || (c.toDropDiameter ?? 0) > 0);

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

      // (Nor does it in the speck a trace of gas squeezes open in a full node)
      if (!layers && node.fluid.phase === 'liquid') continue;
      const gasVolume = layers ? layers.at.upper.V : nodeGasVolume(node);
      if (dt === undefined || !(dt > 0) || !(gasVolume > 0)) continue;
      const props = vaporPropsFor(space);
      // (by its count, or by its mass)
      const cloud = (): boolean => hasParticles(gas) && aerosolMass(gas) >= particleMass(AEROSOL_SOURCE_DIAMETER);
      if (!cloud()) continue;
      // The floor it falls onto is the node's own cross-section, whether what
      // is below is the floor, the water, or the rest of the vessel
      const height = node.height && node.height > 0 ? node.height : Math.cbrt(node.volume);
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
          const moles = props.nSteam + props.nNcg;
          const molecule = ncgMolecule(gas);
          wallFluxes = {
            sensible: flux.sensible, condensing: flux.condensing,
            kGas: props.k, rhoGas: props.rho_g,
            xNcg: moles > 0 ? props.nNcg / moles : 0,
            mNcg: molecule.mass, sigmaNcg: molecule.diameter,
          };
        }
      }
      const r = aerosolRates(massKg, gas.AeroN * PARTICLES_PER_MOL, gasVolume, node.volume / height,
        space.fluid.temperature, space.fluid.pressure, props.mu, props.M, wallFluxes,
        spraysInto(state, node, props.rho_g, lines));
      // One cloud: every class leaves at the same fractional rate, which is
      // the rate the shared size says the mass falls at.
      const fallen = -Math.expm1(-r.massLoss * dt), fell = -gas.AeroN * Math.expm1(-r.numberLoss * dt);
      if (!node.deposited) node.deposited = emptyGasComposition();
      // AEROSOL THAT LEAVES TAKES ITS ENERGY WITH IT. The equation of state
      // prices every mole in the composition as gas (solveMixtureState, over
      // totalMoles), aerosol included - so moles taken out of it while the
      // node's energy stays put leave the same energy in fewer moles and heat
      // the node for nothing. At the rates settling alone reaches that is a
      // slow drift; a condensing wall can take 5% of the cloud a second, and
      // in a small node holding kilograms of aerosol it runs the temperature
      // away. What goes out is what the release operator put in when it
      // released those moles, n Cv T at the space's own temperature, and it
      // goes nowhere: deposited aerosol is outside the node's thermodynamic
      // books, as is the surface it landed on.
      let energyOut = 0;
      for (const c of FP_CLASSES) {
        const settled = gas[c] * fallen;
        gas[c] -= settled;
        if (layers && node.fluid.ncg) node.fluid.ncg[c] -= settled;
        node.deposited[c] += settled;
        energyOut += settled * GAS_PROPERTIES[c].cv;
      }
      gas.AeroN -= fell;
      if (layers && node.fluid.ncg) node.fluid.ncg.AeroN -= fell;
      energyOut = (energyOut + fell * GAS_PROPERTIES.AeroN.cv) * space.fluid.temperature;
      node.fluid.internalEnergy -= energyOut;
      if (layers) layers.upper.U -= energyOut;
      // (the mass goes before the count, and what is left then has no size to clump at)
      if (!cloud()) continue;
      const particles = gas.AeroN * PARTICLES_PER_MOL;
      const dg = countMedianDiameter(aerosolMass(gas), particles);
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
