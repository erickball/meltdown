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
 * nu_opt = cos(alpha)/2 - about 0.478 at a realistic 17 degree nozzle. A 50%
 * reaction stage runs the same algebra with half the drop in the nozzle and
 * comes out as the same parabola with nu_opt about 0.676. In both cases:
 *
 * (Those two figures read "about 0.25" and "about 0.5" until 2026-12. The
 * algebra above was always right; only the arithmetic off it was wrong, by a
 * factor of two - cos(alpha)/2 is 0.25 only at alpha = 60 degrees, and steam
 * nozzles are 14-20. The wrong pair outlived the comment it was written in:
 * it was quoted into a later task brief as the value to implement, so it is
 * corrected in both places rather than only where it is used. See
 * optimumBladeSpeedRatio below for the derivation and the sources.)
 *
 *     efficiency / peak = r (2 - r),      r = nu / nu_opt
 *
 * - zero at a locked rotor (r = 0), peak at r = 1, and zero again at twice
 * the optimum blade-speed ratio. This is the only shape used here; no curve
 * is fitted and no number is asserted beyond the design point itself.
 *
 * BOTH nu AND nu_opt ARE REAL NUMBERS HERE. Until 2026-12 they were not: the
 * model carried no blade diameter and no absolute shaft speed, only a speed
 * as a fraction of rated, so the only reference available was the machine's
 * own design point. Taking "a machine is designed to sit at its optimum" as
 * the definition of that point gives
 *
 *     nu / nu_opt = (u / u_design) * (c_design / c)
 *                 = speed * sqrt(dh_design / dh_s)
 *
 * in which nu_opt CANCELS IDENTICALLY. That got off-design behaviour right
 * but made the stage type unobservable, and left no way at all to describe a
 * machine that was designed badly in the first place: every machine was at
 * its optimum at its design point by construction.
 *
 * So the geometry is now carried. A stage has a MEAN BLADE DIAMETER D and the
 * machine a RATED ROTATIONAL SPEED n, which between them fix the blade speed
 *
 *     u = pi D n / 60 * speed          (m/s, `speed` = fraction of rated)
 *
 * and the stage's own isentropic drop fixes the spouting velocity
 *
 *     c = sqrt(2 dh_s)                 (m/s)
 *
 * so nu = u/c is a dimensionless number with a meaning, and the parabola is
 * placed against the stage type's OWN optimum nu_opt
 * (`optimumBladeSpeedRatio`). A machine whose declared geometry puts it at
 * its optimum reproduces the old behaviour exactly - r collapses back to
 * speed * sqrt(dh_design/dh_s), independent of D, n and nu_opt - and a
 * machine whose geometry does not pays for it, at its design point and
 * everywhere else. That is the capability this buys.
 *
 * WHERE n COMES FROM. Not from a free parameter: a synchronous generator's
 * speed is nailed to the grid, n = 120 f / poles, so a 2-pole 60 Hz machine
 * turns 3600 rpm and a 4-pole one 1800 (`synchronousRpm`). The plant states
 * the grid frequency and the machine its pole count; an rpm that disagrees
 * with the generator is therefore not something this model can be told, which
 * is better than detecting it. `speed` is the rotor speed the electrical
 * model integrates out of the swing equation; without the electrical model a
 * plant has no rotor, so its machines run at rated speed.
 *
 * `dh_design` is the isentropic drop the stage takes with the whole steam
 * path at its design pressures, stamped on each stage node by the factory
 * (stampTurbineStageDesign). It is no longer used by the running expansion -
 * only to size the DEFAULT blade diameter of a machine that declares none
 * (`optimumBladeDiameter`), i.e. to build a well-designed machine.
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
 * The magnitude is bounded, not runaway: with r = u/(nu_opt sqrt(2 dh_s)),
 *
 *     (eta/peak) dh_s = r (2 - r) dh_s
 *                     = 2 u sqrt(dh_s/2) / nu_opt - u^2 / (2 nu_opt^2)
 *
 * so as the available drop collapses the churning work per kilogram tends to
 * -u^2/(2 nu_opt^2) from above - a finite windage work set by the blade speed
 * alone. For a machine at its optimum design geometry that limit is exactly
 * -speed^2 * dh_design, the bound the old form had.
 *
 * ---------------------------------------------------------------------------
 * 1a. WHERE nu_opt COMES FROM - the stage type
 *
 * Run the Euler equation for a stage with degree of reaction R, nozzle angle
 * alpha (measured from the plane of the wheel) and equiangular blading. The
 * fraction (1 - R) of the stage's heat drop is taken in the fixed row, so the
 * velocity leaving it is c_1 = sqrt(2 (1-R) dh_s), and the maximum of the
 * diagram efficiency sits at u/c_1 = cos(alpha)/2 for R = 0 and at
 * u/c_1 = cos(alpha) for R = 1/2. Both are the single statement
 *
 *     u / c_1 = cos(alpha) / (2 (1 - R))
 *
 * and re-expressing it against the stage's own spouting velocity
 * c = sqrt(2 dh_s) = c_1 / sqrt(1 - R) gives one continuous formula for every
 * degree of reaction:
 *
 *     nu_opt = cos(alpha) / (2 sqrt(1 - R))
 *
 * ...for ONE row of blading. A modelled stage here is a whole turbine SECTION
 * of several hundred kJ/kg, which a real machine divides across many rows; N
 * identical rows each take dh_s/N, so each sees c/sqrt(N) and all N are at
 * their optimum when the section's ratio is nu_opt/sqrt(N). That factor is
 * carried too (`optimumBladeSpeedRatio(R, rows)`), and without it the model
 * would ask a single row to swallow a whole LP end and declare a realistically
 * sized rotor badly designed. It cancels out of the blade-speed ratio of a
 * machine with no declared diameter, exactly as the diameter and the rpm do.
 *
 * At a 17 degree nozzle that is 0.478 for a pure impulse stage and 0.676 for
 * a 50% reaction stage - the classical "about 0.5" and "about 0.7". Source:
 * E. L. Kearton, "Steam Turbine Theory and Practice", 7th ed., ch. 6 (impulse
 * blading, u/c_1 = cos(alpha)/2) and ch. 10 (reaction blading,
 * u/c_1 = cos(alpha)); S. L. Dixon and C. A. Hall, "Fluid Mechanics and
 * Thermodynamics of Turbomachinery", 7th ed., ch. 4, which gives the same
 * optima as a function of reaction.
 *
 * NOTE for anyone who read the previous version of this comment: it asserted
 * nu_opt = cos(alpha)/2 "about 0.25 for a realistic nozzle angle", which is
 * wrong by a factor of two - cos(alpha)/2 is 0.25 only at alpha = 60 degrees,
 * and steam nozzles are 14-20 degrees. The impulse optimum is about 0.48 and
 * the reaction optimum about 0.68, and those are the numbers used here.
 *
 * Reaction is left as a CONTINUUM rather than an impulse/reaction enum
 * because the formula above is continuous in R and an enum would be two
 * special cases of it. What is not on that continuum is velocity compounding
 * (a Curtis wheel's two moving rows peak near cos(alpha)/4, because the row
 * count changes, not the reaction); no such stage is modelled, so none is
 * offered.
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
 * Nozzle angle of steam turbine blading (degrees from the plane of the
 * wheel). Fixed rows are set at a shallow angle so the steam leaves them
 * nearly tangentially and most of its velocity is available to the moving
 * row; practice is 14-20 degrees, narrower at the HP end and wider at the LP
 * end where the annulus has to pass a huge volume flow. 17 is the middle of
 * that range and the only place the stage optimum below comes from.
 *
 * Source: E. L. Kearton, "Steam Turbine Theory and Practice", 7th ed., ch. 6
 * (nozzle angles 15-20 degrees in impulse practice); A. S. Leyzerovich,
 * "Steam Turbines for Modern Fossil-Fuel Power Plants" (CRC Press, 2008),
 * sec. 1.3.
 */
export const NOZZLE_ANGLE_DEG = 17;

/**
 * Degree of reaction of a stage that does not state one. Large steam
 * turbines are reaction machines through their HP, IP and LP sections -
 * Parsons-descended drum rotors at nominally 50% reaction - and the one
 * impulse element in a modern set is the single control stage at the
 * throttle, which this model's coarse stages do not resolve separately. So
 * 50% reaction is what an unspecified machine is.
 */
export const DEFAULT_DEGREE_OF_REACTION = 0.5;

/**
 * Generator pole count of a machine that does not state one, and hence
 * 3600 rpm at 60 Hz. Large fossil and gas-reactor sets are 2-pole; the
 * 4-pole half-speed machines belong to saturated-steam LWR practice, where
 * the LP volume flow is too big for a 3600 rpm last stage.
 */
export const DEFAULT_GENERATOR_POLES = 2;

/** Grid frequency a plant that does not state one is synchronised to (Hz). */
export const DEFAULT_GRID_FREQUENCY_HZ = 60;

/**
 * Reference MEAN blade speed of large steam turbine blading (m/s).
 *
 * This is not a free choice: a blade root carries the centrifugal load of its
 * own airfoil, which goes as the square of the tip speed, so blade speed is
 * what limits how much duty a single row can be given. Large sets run mean
 * blade speeds of roughly 250-400 m/s (last-stage TIP speeds reach 550-700
 * m/s on the longest titanium blading, with the mean well below that). 350 is
 * the middle of the mean-speed range.
 *
 * It is used for exactly one thing: deciding how many ROWS of blading a
 * modelled stage stands for when the machine does not say (`defaultBladeRows`
 * below). It never enters the efficiency itself.
 *
 * Source: A. S. Leyzerovich, "Steam Turbines for Modern Fossil-Fuel Power
 * Plants" (CRC Press, 2008), sec. 1.3 and 3.4 (last-stage blading and
 * peripheral speeds); E. L. Kearton, "Steam Turbine Theory and Practice",
 * 7th ed., ch. 15 (blade stresses and the speed they limit).
 */
export const REFERENCE_BLADE_SPEED = 350;

/**
 * How many rows of blading a modelled stage of `designDrop` J/kg stands for,
 * for a machine that does not say.
 *
 * This model's stages are coarse: one modelled stage is a whole HP, IP or LP
 * SECTION, taking several hundred kJ/kg, where a real machine divides that
 * duty across many rows precisely so that no row needs an impossible blade
 * speed. A single row at its optimum ratio would need
 * u = nu_opt sqrt(2 dh_s) - about 950 m/s for a 1000 kJ/kg LP end, three
 * times what steel can stand - so a section is as many rows as it takes to
 * bring that down to a blade speed blading is actually built for:
 *
 *     rows = round( (nu_opt(R) sqrt(2 dh_s) / REFERENCE_BLADE_SPEED)^2 )
 *
 * Without this the model's DEFAULT geometry would be a 5 m rotor turning at
 * 950 m/s, and it would then call a realistically sized 1.8 m rotor badly
 * designed - punishing correct input. Note that it changes no behaviour of a
 * machine that declares no diameter (the row count cancels out of the
 * blade-speed ratio along with the diameter it sets); what it fixes is the
 * geometry the model REPORTS, and what a declared diameter is judged against.
 */
export function defaultBladeRows(designDrop: number, degreeOfReaction: number): number {
  if (!(designDrop > 0)) {
    throw new Error(`[Turbine] cannot divide a design-point enthalpy drop of ${designDrop} J/kg into rows`);
  }
  const singleRowSpeed = optimumBladeSpeedRatio(degreeOfReaction, 1) * Math.sqrt(2 * designDrop);
  // Not a clamp on a continuous quantity: a row count is an integer and one
  // row is the smallest thing a stage can be made of. A stage whose duty is
  // under half a reference row IS one row, running slower than the reference.
  return Math.max(1, Math.round(Math.pow(singleRowSpeed / REFERENCE_BLADE_SPEED, 2)));
}

/**
 * Synchronous speed of a generator (rpm): n = 120 f / poles.
 *
 * This is the ONLY source of a turbine's rated rotational speed. A
 * synchronous machine tied to a grid cannot turn at any other speed, so
 * taking rpm as a free parameter would allow a geometry that disagrees with
 * the generator bolted to it; deriving it makes that unrepresentable.
 */
export function synchronousRpm(frequencyHz: number, poles: number): number {
  if (!(frequencyHz > 0)) {
    throw new Error(`[Turbine] grid frequency ${frequencyHz} Hz is not a frequency a generator can synchronise to`);
  }
  if (!Number.isInteger(poles) || poles < 2 || poles % 2 !== 0) {
    throw new Error(
      `[Turbine] a generator has an even number of poles, at least 2 (one north-south pair), ` +
      `got ${poles}`
    );
  }
  return 120 * frequencyHz / poles;
}

/**
 * The optimum blade-speed ratio nu_opt = u/c of a stage with degree of
 * reaction `R`, measured against the stage's own spouting velocity
 * c = sqrt(2 dh_s): cos(alpha) / (2 sqrt(1 - R)).
 *
 * R = 0 is a pure impulse stage (0.478 at a 17 degree nozzle) and R = 0.5 a
 * 50% reaction stage (0.676). See the module comment for the derivation and
 * the sources.
 *
 * `rows` is how many rows of blading the MODELLED stage stands for, which
 * matters because this model's stages are coarse - a single modelled stage is
 * a whole HP, IP or LP section taking several hundred kJ/kg, where a real
 * machine divides that duty over many rows. N identical rows in series each
 * take dh_s/N, so each row's own spouting velocity is c/sqrt(N) and all N are
 * at their optimum when the SECTION's ratio is nu_opt/sqrt(N). Without this
 * the model would demand the blade speed of a single row asked to swallow a
 * whole section - about 950 m/s for a 1000 kJ/kg LP end, three times what
 * steel blading can stand - and would therefore call a realistically sized
 * rotor badly designed. Leaving it at 1 says the stage is literally one row.
 */
export function optimumBladeSpeedRatio(degreeOfReaction: number, rows = 1): number {
  // R = 1 is a pure reaction (barker-mill) stage: the fixed row does nothing,
  // the spouting velocity of the stage is not a velocity the blading ever
  // sees, and nu_opt diverges. It is not a steam turbine stage, and the
  // formula says so by blowing up rather than by being clamped.
  if (!(degreeOfReaction >= 0 && degreeOfReaction < 1)) {
    throw new Error(
      `[Turbine] degree of reaction ${degreeOfReaction} is not in [0, 1). 0 is a pure impulse ` +
      `stage and 0.5 a 50% reaction stage; at 1 the fixed row takes no heat drop at all and the ` +
      `optimum blade-speed ratio is unbounded.`
    );
  }
  if (!Number.isInteger(rows) || rows < 1) {
    throw new Error(`[Turbine] a modelled stage holds a whole number of rows of blading, at least one, got ${rows}`);
  }
  return Math.cos(NOZZLE_ANGLE_DEG * Math.PI / 180) / (2 * Math.sqrt((1 - degreeOfReaction) * rows));
}

/**
 * Blade speed (m/s) of a row of mean diameter `diameter` (m) on a rotor whose
 * rated speed is `ratedRpm` and which is currently turning `speedFraction` of
 * it: u = pi D n / 60.
 */
export function bladeSpeed(diameter: number, ratedRpm: number, speedFraction: number): number {
  if (!(diameter > 0)) {
    throw new Error(`[Turbine] mean blade diameter ${diameter} m is not a diameter`);
  }
  if (!(ratedRpm > 0)) {
    throw new Error(`[Turbine] rated rotational speed ${ratedRpm} rpm is not a speed`);
  }
  if (!(speedFraction >= 0)) {
    throw new Error(`[Turbine] shaft speed ${speedFraction} is not a non-negative fraction of rated`);
  }
  return Math.PI * diameter * ratedRpm * speedFraction / 60;
}

/**
 * Mean blade diameter (m) that puts a stage taking `designDrop` (J/kg) at
 * rated speed exactly at its optimum blade-speed ratio - i.e. the diameter a
 * competent designer would have chosen for that duty.
 *
 * This is what a machine that declares no geometry of its own is given, and
 * it is why such a machine behaves exactly as it did before the geometry
 * existed: substituting it back gives r = speed * sqrt(dh_design/dh_s) with
 * every trace of D, n and nu_opt cancelled.
 */
export function optimumBladeDiameter(
  designDrop: number, ratedRpm: number, degreeOfReaction: number, rows = 1,
): number {
  if (!(designDrop > 0)) {
    throw new Error(`[Turbine] cannot size blading for a design-point enthalpy drop of ${designDrop} J/kg`);
  }
  const u = optimumBladeSpeedRatio(degreeOfReaction, rows) * Math.sqrt(2 * designDrop);
  return 60 * u / (Math.PI * ratedRpm);
}

/**
 * The blade-speed-ratio factor: efficiency as a fraction of the stage's peak,
 * from the Euler parabola r (2 - r).
 *
 * `bladeSpeed` is the stage's absolute blade speed now (m/s, already carrying
 * the shaft's speed fraction), `actualDrop` its isentropic enthalpy drop now
 * (J/kg) and `optimumRatio` its own nu_opt (`optimumBladeSpeedRatio`).
 * Together they give r = nu/nu_opt = u / (nu_opt sqrt(2 dh_s)), which is 1 -
 * and the factor 1 - when the stage is at its optimum.
 */
export function bladeSpeedFactor(bladeSpeed: number, actualDrop: number, optimumRatio: number): number {
  if (!(bladeSpeed >= 0) || !(actualDrop > 0) || !(optimumRatio > 0)) {
    throw new Error(
      `[Turbine] blade-speed factor needs a non-negative blade speed, a positive enthalpy drop ` +
      `and a positive optimum ratio, got u=${bladeSpeed} m/s, actualDrop=${actualDrop} J/kg, ` +
      `nu_opt=${optimumRatio}`
    );
  }
  const r = bladeSpeed / (optimumRatio * Math.sqrt(2 * actualDrop));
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
