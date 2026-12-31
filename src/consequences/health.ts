/**
 * What a dose does to a person: early death and lung injury, which have
 * thresholds, and cancer later on (MACCS Theory Manual ch. 6). Parameters are
 * SOARCA's, from NUREG/CR-7009 Tables 4-17 and 4-18.
 */
import { acuteColumn, column, type AcuteOrgan, type Organ } from './dose';

interface Early { organ: AcuteOrgan; half: number; shape: number; threshold: number }   // Gy
const FATAL: readonly Early[] = [
  { organ: 'marrow', half: 5.6, shape: 6.1, threshold: 2.32 },
  { organ: 'lung', half: 23.5, shape: 9.6, threshold: 13.6 },
  { organ: 'stomach', half: 12.1, shape: 9.3, threshold: 6.5 },
];
const PNEUMONITIS: Early = { organ: 'lung', half: 16.6, shape: 7.3, threshold: 9.2 };

const hazard = (e: Early, dose: number): number => dose < e.threshold ? 0 : Math.LN2 * (dose / e.half) ** e.shape;

/** Deaths per Sv over a lifetime, given all at once. `slow` divides it for
 *  small doses. The pancreas stands for every tissue not named. */
const CANCER: ReadonlyArray<{ organ: Organ; perSv: number; slow: number }> = [
  { organ: 'marrow', perSv: 0.0111, slow: 2 },
  { organ: 'bone', perSv: 0.00019, slow: 2 },
  { organ: 'breast', perSv: 0.00506, slow: 1 },
  { organ: 'lung', perSv: 0.0198, slow: 2 },
  { organ: 'thyroid', perSv: 0.000648, slow: 2 },
  { organ: 'liver', perSv: 0.003, slow: 2 },
  { organ: 'colon', perSv: 0.0208, slow: 2 },
  { organ: 'pancreas', perSv: 0.0493, slow: 2 },
];
const SMALL_DOSE = 0.2;   // Sv effective

export interface Risk { earlyDeath: number; lungInjury: number; cancerDeath: number }

/** `dose` holds one person's row of COLUMNS, starting at `at`. */
export function riskFrom(dose: Float64Array, at = 0): Risk {
  let h = 0;
  for (const e of FATAL) h += hazard(e, dose[at + acuteColumn(e.organ)]);
  const earlyDeath = -Math.expm1(-h);
  const lungInjury = -Math.expm1(-hazard(PNEUMONITIS, dose[at + acuteColumn('lung')]));
  const small = dose[at] < SMALL_DOSE;
  let cancer = 0;
  for (const c of CANCER) cancer += c.perSv / (small ? c.slow : 1) * dose[at + column(c.organ)];
  // The linear risk is meant for small numbers; nobody dies of both
  return { earlyDeath, lungInjury, cancerDeath: Math.min(cancer, 1) * (1 - earlyDeath) };
}
