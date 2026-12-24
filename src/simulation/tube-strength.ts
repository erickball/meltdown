/**
 * How strong each tube in a bundle is.
 *
 * A bundle is thousands of tubes in parallel, one flow node and one pressure
 * boundary in this model. They are not equally strong, and what a rupture
 * looks like depends on that: one tube goes, the load on the others hardly
 * changes, and the next goes only if the load keeps rising. So the bundle
 * needs the strengths of its weakest few, not one strength for all of them.
 *
 * Strengths are log-normal about the material's typical value, the same
 * scatter every other wall is drawn from. Rather than drawing and storing
 * thousands of them, the bundle takes them systematically: tube k of N, in
 * order of strength, sits at probability (k - 1 + offset) / N, with one random
 * offset in (0, 1) for the bundle. That spaces them as a real sample is
 * spaced on average, leaves the weakest one random, and gives both directions
 * (the strength of tube k, and how many tubes are weaker than a given load) in
 * closed form.
 */
import { erfc } from './triso';

/**
 * Spread of a wall's real strength about its material's typical ultimate,
 * as a log-normal sigma. Heat-to-heat ultimate strength of a plate or forging
 * grade scatters by ~5-8% (CoV), and burst tests of vessels land within
 * about +/-10% of the ultimate-strength prediction; 0.07 covers both. The
 * median is 1 on purpose: the creep fits in materials.ts are normalised to
 * those same typical ultimates, so a median above 1 would quietly loosen
 * every creep life the fits were calibrated for. Log-normal because a
 * strength cannot go negative, so nothing needs a floor.
 */
export const STRENGTH_SCATTER_SIGMA_LN = 0.07;

/** Fraction of walls weaker than strength factor `f` (median 1). */
export function fractionWeakerThan(f: number): number {
  if (!(f > 0)) return 0;
  return 0.5 * erfc(-Math.log(f) / (STRENGTH_SCATTER_SIGMA_LN * Math.SQRT2));
}

/** Strength factor of tube `k` (1 = weakest) of `count`. */
export function tubeStrengthFactor(k: number, count: number, offset: number): number {
  if (!(k >= 1 && k <= count && offset > 0 && offset < 1)) {
    throw new Error(`[TubeStrength] no tube ${k} of ${count} at offset ${offset}`);
  }
  const p = (k - 1 + offset) / count;
  // Bisect on the log strength, in standard deviations. 12 of them is a
  // probability of 1e-33 either side, past any count of tubes.
  let lo = -12, hi = 12;
  for (let i = 0; i < 60; i++) {
    const z = (lo + hi) / 2;
    if (0.5 * erfc(-z / Math.SQRT2) < p) lo = z; else hi = z;
  }
  return Math.exp(STRENGTH_SCATTER_SIGMA_LN * (lo + hi) / 2);
}

/** How many of `count` tubes are weaker than strength factor `f`. */
export function tubesWeakerThan(f: number, count: number, offset: number): number {
  // Tube k is weaker when (k - 1 + offset) / count < p
  return Math.max(0, Math.min(count, Math.ceil(fractionWeakerThan(f) * count - offset)));
}
