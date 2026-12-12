/**
 * FuelPoolSpreadingRateOperator - a liquid-fuel spill creeping over a floor.
 *
 * A spilled tank does not make a lump and it does not instantly occupy its
 * equilibrium footprint: it spreads at a finite rate, and the rate matters
 * because a pool fire's size is set by its AREA. Twice the footprint is twice
 * the fire, so the spreading law is the thing that decides how bad a leak
 * gets, not the burning law.
 *
 * THE LAW IS LUBRICATION THEORY, WITH NOTHING FITTED. A thin liquid layer
 * driven by its own hydrostatic head and resisted by viscous shear against
 * the floor carries a flux per unit width
 *
 *     q = (rho g h^3 / 3mu) * (-dh/dx)
 *
 * Taking the pool's own slope over its own radius (dh/dx ~ -h/R) and dividing
 * by the depth gives the front speed, and the area follows:
 *
 *     dR/dt = rho g h^3 / (3 mu R)
 *     dA/dt = 2 pi R dR/dt = 2 pi rho g h^3 / (3 mu)
 *
 * In that thin-film limit the radius cancels and the footprint grows at a
 * rate set only by depth. It also reproduces the classical result without
 * being told to: for a fixed volume, h = V/A gives A^3 dA = C V^3 dt, so
 * A ~ t^(1/4) and R ~ t^(1/8), the viscous gravity current's self-similar
 * law. See check-fuel-pool.ts, which measures the exponent rather than
 * trusting it.
 *
 * BUT A FRESH SPILL IS NOT A THIN FILM, AND THAT MATTERS. Lubrication theory
 * assumes h << R. A burst day tank starts as the opposite - 500 kg of diesel
 * on half a square metre is over a metre deep, a bucket rather than a film -
 * and the viscous law extrapolated there returns ~1e7 m2/s, which is not slow
 * convergence but nonsense: no front moves at 1e3 m/s. The resistance that
 * actually governs a deep release is INERTIAL, the dam-break problem, whose
 * front runs at a Froude-limited speed
 *
 *     u_inertial = Fr sqrt(g h),   Fr ~ 1.2
 *
 * a few m/s for a metre-deep pool. So the front sees two resistances IN
 * SERIES and the speed is their harmonic mean, exactly as the oxidant
 * transport chains in graphite-oxidation.ts and the cladding operator are
 * built:
 *
 *     1/u = 1/u_viscous + 1/u_inertial
 *     dA/dt = 2 pi R u
 *
 * Nothing switches between regimes. A deep release is inertial because that
 * term is the smaller, a thinning pool becomes viscous as h falls, and the
 * crossover emerges from the two expressions rather than being placed. The
 * thin-film asymptote is unchanged, so the t^(1/4) law above still holds
 * where it should - which is the test that this did not break it.
 *
 * WHAT STOPS IT (AND WHY THERE IS NO 5 cm CONSTANT). Diesel wets concrete, so
 * there is no surface-tension equilibrium thickness to arrest it - a wetting
 * liquid would in principle thin forever. What actually stops a spill is
 * liquid caught in the floor's surface texture, where it can no longer flow.
 * So the driving head is the depth ABOVE that retained film:
 *
 *     dA/dt = 2 pi rho g max(0, h - h_retained)^3 / (3 mu)
 *
 * which goes to zero smoothly as the pool thins onto the roughness, with no
 * threshold and no clamp. `floorRoughness` is a property of the FLOOR, not of
 * the fuel, which is the right home for it: the same diesel on a smooth steel
 * drip tray spreads further than on broom-finished concrete.
 *
 * STRATIFICATION OVER WATER, which is the sprinkler case. Fuel floats. Once
 * there is standing water on the floor - sprinklers, a hose stream, a leak -
 * the pool is no longer spreading over concrete but over water, and water
 * fills the roughness that was holding the fuel back:
 *
 *     h_retained = max(0, floorRoughness - waterDepth)
 *
 * No branch on "is there water": the texture is simply drowned, and once it
 * is, the fuel spreads over a smooth liquid surface and runs much further and
 * thinner. That is the real and somewhat unwelcome behaviour of putting water
 * on an oil spill, and it falls out of one subtraction.
 *
 * CONFINEMENT. The front stops at the wall. With no compartment geometry yet
 * (rooms are not flow nodes until the compartment work lands), the free
 * fraction of the perimeter is taken as 1 - A/A_floor: as the pool fills its
 * floor there is less and less front still free to advance, and the growth
 * shuts off smoothly as A approaches A_floor instead of being clipped there.
 * This is exact for a pool spreading self-similarly into a room of its own
 * shape and WRONG for a long corridor, where a pool reaches the side walls
 * long before it fills the floor and should then advance only along the
 * corridor. It is the one geometric closure in this file that is not derived
 * - flagged for Erick, and due for replacement by real room geometry.
 *
 * NOT MODELLED:
 * - Flow between compartments: a spill reaching a doorway or a floor drain
 *   should leave. That needs the compartment network, and until then a pool
 *   is confined to its own floor.
 * - Slope. A real floor is graded to a drain, and a sloped floor spreads
 *   asymmetrically and much faster downhill.
 */

import { SimulationState } from '../types';
import { RateOperator, StateRates, createZeroRates } from '../rk45-solver';
import { fuelByKey, fuelDensity, fuelViscosity } from '../fuels';
import { nodeLiquidLevel } from './control-system';

const GRAVITY = 9.80665;

/**
 * Froude number of a gravity-current front, u = Fr sqrt(g h).
 *
 * 1.2 is the classical Benjamin/von Karman value for a dense current into a
 * much lighter ambient, which is a spill into air.
 */
const FRONT_FROUDE = 1.2;

/** Per-pool diagnostics for the UI and the check script. */
export interface FuelPoolDiagnostics {
  nodeId: string;
  fuel: string;
  /** Wetted footprint (m2) */
  area: number;
  /** Mean depth over that footprint (m) */
  depth: number;
  /** Depth held in the floor texture, after any water has drowned it (m) */
  retainedDepth: number;
  /** Standing water on the floor under the pool (m) */
  waterDepth: number;
  /** Fraction of the floor the pool covers */
  floorFraction: number;
  /** m2/s the footprint is currently growing by */
  spreadRate: number;
}

export class FuelPoolSpreadingRateOperator implements RateOperator {
  name = 'FuelPoolSpreading';

  /** Last evaluation's diagnostics, keyed by thermal-node id. */
  public diagnostics = new Map<string, FuelPoolDiagnostics>();

  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    this.diagnostics.clear();

    for (const [id, node] of state.thermalNodes) {
      const pool = node.fuelPool;
      if (!pool) continue;
      if (!(pool.floorArea > 0)) {
        throw new Error(
          `[FuelPoolSpreading] Pool '${id}' has floorArea=${pool.floorArea}. ` +
          `A pool needs a floor to spread over; there is no default.`
        );
      }

      const fuel = fuelByKey(pool.fuel);
      // A solid cannot form a pool, and asking it for a viscosity would throw
      // deep inside the rate expression where the message is less use.
      if (!fuel.liquid) {
        throw new Error(
          `[FuelPoolSpreading] Pool '${id}' is made of ${fuel.label}, which is not ` +
          `a liquid. A solid fuel burns where it is; it does not pool.`
        );
      }

      // An empty or not-yet-spread pool has no spreading to do. Both are
      // ordinary states (a drip tray before the leak starts), not errors.
      if (!(node.mass > 0) || !(pool.area > 0)) continue;

      const rho = fuelDensity(fuel, node.temperature);
      const mu = fuelViscosity(fuel, node.temperature);
      const depth = node.mass / (rho * pool.area);

      // Standing water under the pool drowns the floor texture that would
      // otherwise hold the fuel back. The pool floats on it either way.
      const gasNode = node.associatedVesselNode
        ? state.flowNodes.get(node.associatedVesselNode)
        : undefined;
      const waterDepth = gasNode ? nodeLiquidLevel(gasNode) : 0;
      const retained = Math.max(0, pool.floorRoughness - waterDepth);

      // Head above the retained film is what drives the front
      const drivingDepth = Math.max(0, depth - retained);
      // Free perimeter: shuts off as the pool fills its floor (see header)
      const freeFraction = Math.max(0, 1 - pool.area / pool.floorArea);

      // Front speed: viscous shear and inertia in series (see header)
      const radius = Math.sqrt(pool.area / Math.PI);
      const uViscous = (rho * GRAVITY * drivingDepth ** 3) / (3 * mu * radius);
      const uInertial = FRONT_FROUDE * Math.sqrt(GRAVITY * drivingDepth);
      const uFront = uViscous > 0 ? 1 / (1 / uViscous + 1 / uInertial) : 0;

      const spreadRate = freeFraction === 0 || drivingDepth === 0
        ? 0
        : 2 * Math.PI * radius * uFront * freeFraction;

      this.diagnostics.set(id, {
        nodeId: id,
        fuel: fuel.label,
        area: pool.area,
        depth,
        retainedDepth: retained,
        waterDepth,
        floorFraction: pool.area / pool.floorArea,
        spreadRate,
      });

      if (spreadRate > 0) {
        const nodeRates = rates.thermalNodes.get(id) ?? { dTemperature: 0 };
        nodeRates.dPoolArea = (nodeRates.dPoolArea ?? 0) + spreadRate;
        rates.thermalNodes.set(id, nodeRates);
      }
    }

    return rates;
  }

  /**
   * The stiffness here is the pool's own feedback on itself, not the distance
   * to the wall. Depth is mass/area, so letting the area grow appreciably in
   * one step collapses the depth, and the rate depends on depth cubed (or its
   * square root when inertial): a step that doubles the area overstates the
   * spreading for the whole of it by up to 8x. So the limit is a fractional
   * change in the AREA, which is the quantity feeding back.
   *
   * Capped as well by the room left on the floor, so a confined spill cannot
   * step past its own wall and rely on the error norm to notice afterwards.
   * Same shape as the prompt-jump cap in neutronics - rate-derived, not a
   * fixed number.
   */
  getMaxStableDt(state: SimulationState): number {
    let limit = Infinity;
    for (const [id, node] of state.thermalNodes) {
      if (!node.fuelPool) continue;
      const d = this.diagnostics.get(id);
      if (!d || !(d.spreadRate > 0)) continue;
      limit = Math.min(limit, 0.1 * d.area / d.spreadRate);
      const remaining = node.fuelPool.floorArea - node.fuelPool.area;
      if (remaining > 0) limit = Math.min(limit, 0.5 * remaining / d.spreadRate);
    }
    return limit;
  }
}
