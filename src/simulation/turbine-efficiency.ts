/**
 * Steam-turbine stage efficiency: what the isentropic efficiency of a stage
 * actually is, away from the design point.
 *
 * The expansion itself lives in turbine-expansion.ts - this module only says
 * what number to hand it. Until 2026-12 that number was a single constant,
 * 0.87, for every stage of every machine at every operating point: a locked
 * rotor still extracted 87% of the available enthalpy drop, and an LP end
 * running at 12% exhaust wetness paid nothing for the water it was throwing
 * at its blades. Two dependencies dominate the real thing, and both are
 * available here without any new plant state.
 *
 * THE ANCHOR. `TURBINE_ISENTROPIC_EFFICIENCY` is now the DESIGN-POINT PEAK
 * efficiency - what the machine makes at rated speed on dry steam at its
 * design pressure ratio. Everything below multiplies it, and both factors are
 * exactly 1 there, so a machine sitting at its design point on dry steam
 * behaves precisely as it did before.
 *
 * ---------------------------------------------------------------------------
 * 1. BLADE-SPEED RATIO (u/c)
 *
 * A stage's work comes out of the Euler turbine equation, and for a
 * single-row impulse stage with blade speed u, nozzle spouting velocity
 * c = sqrt(2 dh_s), nozzle angle alpha and blade velocity coefficient k it is
 *
 *     w = 2 u (c cos(alpha) - u) (1 + k)
 *
 * so the diagram efficiency w / dh_s = 4 (1 + k) nu (cos(alpha) - nu), with
 * nu = u/c. That is a PARABOLA in nu which vanishes at nu = 0 and at
 * nu = cos(alpha), and therefore peaks halfway between, at
 * nu_opt = cos(alpha)/2 - about 0.25 for a realistic nozzle angle. A 50%
 * reaction stage runs the same algebra with half the drop in the nozzle and
 * comes out as the same parabola with nu_opt about 0.5. In both cases:
 *
 *     efficiency / peak = r (2 - r),      r = nu / nu_opt
 *
 * - zero at a locked rotor (r = 0), peak at r = 1, and zero again at twice
 * the optimum blade-speed ratio. This is the only shape used here; no curve
 * is fitted and no number is asserted beyond the design point itself.
 *
 * WHY nu_opt ITSELF NEVER APPEARS. The optimum is a property of the blading's
 * geometry (nozzle angle and degree of reaction), which this model does not
 * carry - there is no blade diameter and no absolute shaft speed anywhere in
 * the plant, only a speed as a fraction of rated. What the model DOES have is
 * the machine's design point, and a machine is designed to sit at its
 * optimum. Taking that as the definition of the design point,
 *
 *     nu / nu_opt = (u / u_design) * (c_design / c)
 *                 = speed * sqrt(dh_design / dh_s)
 *
 * and nu_opt cancels out identically. That is why there is no 'impulse vs
 * reaction' property here: with the design point anchored at the optimum,
 * the stage type is unobservable - it would be a dial with no effect on
 * anything. It becomes observable only if an absolute blade speed is added
 * (a mean blade diameter and a rated rpm), which would also let a machine be
 * designed deliberately OFF its optimum; that is a bigger change than this
 * one and has not been made.
 *
 * `dh_design` is the isentropic drop the stage takes with the whole steam
 * path at its design pressures, stamped on each stage node by the factory
 * (stampTurbineDesignStageDrops). `speed` is the rotor speed the electrical
 * model integrates out of the swing equation; without the electrical model a
 * plant has no rotor, so its machines run at rated speed and the factor is
 * driven by the enthalpy drop alone.
 *
 * WHAT THIS BUYS. A tripped machine coasting down loses efficiency as the
 * square of its speed error and reaches exactly zero at a locked rotor,
 * which is the whole point. Note also what it does NOT do: a choked nozzle
 * row passes a flow proportional to its inlet pressure, so Stodola makes
 * every interstage pressure droop in proportion to the flow and the stage
 * PRESSURE RATIOS - and hence dh_s - barely move at part load. So a
 * governed machine at half load stays near its peak, as a real one does,
 * and the term bites where it should: on speed, on a collapsed condenser
 * vacuum (which shortens the last stage's drop without shortening its
 * neighbours'), and on a throttled inlet.
 *
 * Past r = 2 the parabola goes NEGATIVE, and it is left to. A rotor spinning
 * in steam that is barely expanding does not extract work, it churns -
 * ventilation loss, the reason LP stages heat their steam at very low load.
 * The magnitude is bounded, not runaway: for large r the factor goes as
 * -r^2, so eta * dh_s -> -speed^2 * dh_design, a finite windage work per
 * kilogram set by the stage's design duty.
 *
 * ---------------------------------------------------------------------------
 * 2. WETNESS (the Baumann rule)
 *
 * Water droplets in the steam do not follow it through the blading: they are
 * flung out, drag on the blades and are accelerated at the steam's expense.
 * Baumann's rule, from his survey of large-set practice, is that the stage
 * loses about one percentage point of efficiency for each one percent of
 * MEAN wetness through the stage:
 *
 *     eta_wet / eta_dry = 1 - BAUMANN_FACTOR * y_mean
 *
 * with y_mean = (y_inlet + y_outlet)/2. Source: K. Baumann, "Some recent
 * developments in large steam turbine practice", Journal of the Institution
 * of Electrical Engineers 59 (1921) 565-623 - the original statement of the
 * rule; restated in these terms by A. S. Leyzerovich, "Steam Turbines for
 * Modern Fossil-Fuel Power Plants" (CRC Press, 2008), sec. 1.4, and in
 * Kearton, "Steam Turbine Theory and Practice", 7th ed., ch. 13.
 *
 * The coefficient is quoted anywhere from about 0.4 to 1.0: the low end
 * belongs to modern LP blading with interstage moisture catchers and
 * hollow-trailing-edge suction, the high end to Baumann's own plain-bladed
 * machines. 1.0 is used here - it is the classical value the rule is named
 * for, it is the conservative end, and it is the only one of the range that
 * is a primary source rather than a vendor-specific fit. A plant that wants
 * the modern number can have it, but it should arrive as a per-machine
 * property with its own provenance, not as a quietly softer constant.
 *
 * The outlet wetness depends on the efficiency, which depends on the outlet
 * wetness, so this is a fixed point - solved in turbine-expansion.ts by
 * iterating to convergence rather than by a single pass, because the
 * isentropic drop is memoized and the iteration is therefore nearly free.
 * The map is a strong contraction (its derivative is about
 * eta * BAUMANN_FACTOR/2 * dh_s/dh_fg, a few percent), so it converges in a
 * handful of steps; failing to converge means something is wrong with the
 * property surface, and it throws.
 */

/**
 * Design-point PEAK isentropic efficiency of a steam turbine stage: what the
 * blading makes at its optimum blade-speed ratio on dry steam. A reasonable
 * figure for a modern large machine. A turbine-generator component's own
 * `efficiency` overrides it; this is the default for a machine that does not
 * state one.
 */
export const TURBINE_ISENTROPIC_EFFICIENCY = 0.87;

/**
 * Baumann's coefficient: efficiency lost per unit of MEAN stage wetness.
 * 1.0 = one percentage point of efficiency per one percent of wetness.
 * See the module comment for the source and for why the classical 1.0 is
 * used rather than the 0.4-0.8 modern-blading values.
 */
export const BAUMANN_FACTOR = 1.0;

/**
 * The blade-speed-ratio factor: efficiency as a fraction of the stage's peak,
 * from the Euler parabola r (2 - r).
 *
 * `designDrop` and `actualDrop` are the stage's isentropic enthalpy drops
 * (J/kg) at its design point and now; `speed` is the shaft speed as a
 * fraction of rated. Together they give r = nu/nu_opt (see the module
 * comment), which is 1 - and the factor 1 - at the design point.
 */
export function bladeSpeedFactor(designDrop: number, actualDrop: number, speed: number): number {
  if (!(designDrop > 0) || !(actualDrop > 0) || !(speed >= 0)) {
    throw new Error(
      `[Turbine] blade-speed factor needs positive enthalpy drops and a non-negative speed, ` +
      `got designDrop=${designDrop} J/kg, actualDrop=${actualDrop} J/kg, speed=${speed}`
    );
  }
  const r = speed * Math.sqrt(designDrop / actualDrop);
  return r * (2 - r);
}

/**
 * The Baumann factor: efficiency as a fraction of the dry-steam value, for a
 * stage whose steam is `meanWetness` wet on average (0 = dry, 0.1 = 10%).
 */
export function baumannFactor(meanWetness: number): number {
  if (!(meanWetness >= 0 && meanWetness <= 1)) {
    throw new Error(`[Turbine] mean stage wetness ${meanWetness} is not a fraction`);
  }
  return 1 - BAUMANN_FACTOR * meanWetness;
}
