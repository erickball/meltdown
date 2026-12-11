/**
 * Where a reactor's power actually lands: not all of it in the fuel.
 *
 * A few percent of fission energy leaves the fuel as gamma rays and deposits
 * in whatever large structures sit nearest the core. For a pebble-bed HTGR
 * that is a few percent of thermal power, most of it in the graphite
 * reflector with the rest split between the core barrel and the vessel.
 *
 *
 * It matters for two reasons. The reflector is already self-heating at
 * megawatts before any decay heat is counted, which is the starting condition
 * of every loss-of-cooling transient; and the cavity cooling system has to
 * carry the ex-core share continuously in normal operation, and the vessel
 * and barrel terms here are the same order as that system's normal duty.
 *
 * HOW THIS IS MODELLED. Gammas born in the core cross the surrounding shells
 * in turn, each shell absorbing a fraction of what reaches it:
 *
 *     absorbed_i = arriving_i * (1 - exp(-(mu/rho)_i * rho_i * t_i))
 *
 * so the split follows from geometry and materials and moves correctly if a
 * reflector is made thicker or a vessel wall thinner. That is the point: a
 * sandbox where the user can rebuild the core cannot carry three hard-coded
 * megawatt figures, which would be silently wrong for any other reactor.
 *
 * WHAT IS CALIBRATED, AND WHAT THAT MEANS. The coefficients below are
 * EFFECTIVE removal coefficients, not first-principles attenuation
 * coefficients. A single-group exponential in the true mu/rho would predict
 * almost nothing reaching the vessel - 1 m of graphite is about eight mean
 * free paths at 2 MeV, so exp(-8) - because it ignores buildup: scattered
 * photons carry on downstream instead of vanishing. The values here are the
 * true attenuation coefficients reduced by a buildup factor, fitted so the
 * split matched a reference pebble-bed design, then ROUNDED to two figures:
 * they carry the form, not any particular plant's answer.
 *
 * The fit is not arbitrary, and here is the check. Dividing the real 2 MeV
 * mass attenuation coefficients by the fitted values gives the implied
 * buildup factors:
 *
 *   graphite   0.0445 cm2/g / 0.0070 = 6.4   over ~8 mean free paths
 *   steel      0.0425 cm2/g / 0.0170 = 2.5   over ~2 mean free paths
 *
 * Both land where shielding tables put buildup at those depths (roughly
 * 10-20 at eight mean free paths in a low-Z shield, 2-3 at two in iron). So
 * the functional form is carrying the physics and the constants are doing
 * what constants of this kind should: absorbing the spectrum and the buildup
 * that a one-group model cannot represent.
 *
 * KNOWN LIMITATION. One coefficient per material cannot reproduce spectral
 * HARDENING. The beam reaching the vessel has already been filtered by the
 * reflector and barrel, so it penetrates better per unit mass than the fitted
 * coefficient says - which is why the design has the vessel absorbing a
 * SMALLER fraction of what arrives than the thinner barrel does,
 * something no single-coefficient model can do. Fitting steel to the barrel
 * therefore leaves the vessel reading high. Representing it properly needs
 * at least two energy groups, which is a bigger change than a few hundred
 * kW justifies.
 */

/** Fraction of total thermal power that leaves the fuel as gammas and lands
 *  in ex-core structures. A few percent; 2.5% is the pebble-bed scale. */
export const GAMMA_ESCAPE_FRACTION = 0.025;

/**
 * Effective gamma removal coefficients (m2/kg). See the header: these are
 * attenuation reduced by buildup, fitted against a reference pebble-bed
 * shell stack and rounded to two figures.
 */
export const GAMMA_MU_OVER_RHO: Readonly<Record<string, number>> = {
  /** Nuclear graphite - reflector and pebble matrix alike. */
  graphite: 7.0e-4,
  /** Carbon and low-alloy steels: core barrel, vessel, SA-508. */
  steel: 1.7e-3,
};

/** One shell the escaping gammas cross, in the order they cross it. */
export interface GammaShell {
  /** Thermal node that absorbs this shell's share. */
  thermalNodeId: string;
  /** Material key into GAMMA_MU_OVER_RHO. */
  material: keyof typeof GAMMA_MU_OVER_RHO | string;
  /** kg/m3 */
  density: number;
  /** m - thickness along the gamma path (radially outward). */
  thickness: number;
}

export interface GammaShare {
  thermalNodeId: string;
  /** Fraction of TOTAL thermal power deposited in this shell. */
  share: number;
}

/**
 * The share of total thermal power each shell absorbs, plus what escapes
 * past the last one.
 *
 * Shells must be given in the order the gammas cross them, innermost first.
 * The escaping remainder is returned rather than forced into the last shell:
 * it is typically a few hundred kW that genuinely reaches the reactor
 * cavity and shows up as RCCS load, and pretending the vessel swallowed it
 * would overstate vessel heating.
 */
export function gammaShellShares(
  shells: readonly GammaShell[], escapeFraction = GAMMA_ESCAPE_FRACTION,
): { shares: GammaShare[]; escaped: number } {
  if (!(escapeFraction >= 0 && escapeFraction < 1)) {
    throw new Error(
      `[gamma] escape fraction must be in [0, 1), got ${escapeFraction}.`);
  }
  const shares: GammaShare[] = [];
  let arriving = escapeFraction;
  for (const shell of shells) {
    const muOverRho = GAMMA_MU_OVER_RHO[shell.material];
    if (muOverRho === undefined) {
      throw new Error(
        `[gamma] no effective removal coefficient for material '${shell.material}' ` +
        `(shell '${shell.thermalNodeId}'). Known: ${Object.keys(GAMMA_MU_OVER_RHO).join(', ')}. ` +
        `Add one to GAMMA_MU_OVER_RHO rather than defaulting - a wrong coefficient here ` +
        `silently misplaces megawatts.`);
    }
    if (!(shell.density > 0) || !(shell.thickness > 0)) {
      throw new Error(
        `[gamma] shell '${shell.thermalNodeId}' has density ${shell.density} kg/m3 and ` +
        `thickness ${shell.thickness} m; both must be positive to attenuate anything.`);
    }
    const absorbed = arriving * (1 - Math.exp(-muOverRho * shell.density * shell.thickness));
    shares.push({ thermalNodeId: shell.thermalNodeId, share: absorbed });
    arriving -= absorbed;
  }
  return { shares, escaped: arriving };
}
