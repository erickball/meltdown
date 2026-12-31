/**
 * Structural materials for pressure boundaries - creep-rupture behaviour.
 *
 * Whether a component survives depends as much on WHAT IT IS MADE OF as on how
 * hard you push it. A low-alloy steel duct carrying 750 C helium at 60 bar
 * ruptures in under two minutes; the same duct in Alloy 800H lasts days. That
 * factor of thousands is why gas reactors are buildable at all, and it is the
 * kind of thing a player should be able to get wrong.
 *
 * MODEL: Larson-Miller time-temperature parameter.
 *
 *   LMP = T_K * (C + log10(t_rupture[h]))
 *   LMP_required(s) = A - B * log10(s),   s = sigma / sigma_ultimate
 *
 * Stress enters as the RATIO to ultimate, because the rest of the burst model
 * already defines burst pressure as "where the wall reaches ultimate strength".
 * So s = P_gauge / P_burst falls straight out with no extra geometry.
 *
 * Each material's (C, A, B) is fitted to two published stress-rupture points
 * and checked against a third - see the per-material notes. Cold components
 * get astronomically long rupture times from the same formula, so there is no
 * threshold anywhere.
 */

export type StructuralMaterial =
  | 'low-alloy-steel'
  | 'stainless-304'
  | 'alloy-800h';

export interface MaterialCreepData {
  label: string;
  /** Larson-Miller constant C in LMP = T*(C + log10 t_h) */
  lmC: number;
  /** LMP_required(s) = lmA - lmB*log10(s) */
  lmA: number;
  lmB: number;
  /** Typical ultimate tensile strength (MPa). Sets every wall's burst
   *  pressure (hoop stress at ultimate, times a median-1 strength scatter -
   *  factory.ts initializeBurstStates), and so the creep stress ratio
   *  P/P_burst = sigma/sigma_u that the (A, B) fits below are normalised to.
   *  Change it and refit, or every creep life moves with it. */
  ultimateMPa: number;
  /** Yield strength (MPa). With ultimateMPa it sets the code design stress
   *  a rating sizes the wall at (wall-sizing.ts): min(S_u/3, 2S_y/3) under
   *  Section III, min(S_u/3.5, 2S_y/3) under Section VIII. */
  yieldMPa: number;
  /** Upper-shelf Charpy V-notch energy (J, full-size specimen): how much work
   *  a running tear costs. Sets the pressure a tear stops at and how fast it
   *  runs (burst-operator.ts openTear). Upper shelf only - there is no
   *  brittle transition in this model, cold or irradiated. */
  charpyJ: number;
  /** Temperature above which this alloy is outside its qualified range (K).
   *  Not a cliff - creep already handles the physics - but useful for UI. */
  serviceLimitK: number;
  /**
   * Hot strength: ultimate tensile strength at temperature as a fraction of
   * the room-temperature `ultimateMPa`, as (degrees C, factor) pairs.
   *
   * `ultimateMPa` is a room-temperature number, so without this every wall in
   * the model bursts at its cold strength however hot it is - a 750 C hot duct
   * was being credited with the same hoop capacity as the same duct at 20 C.
   * Interpolated linearly by hotStrengthFactor() below.
   *
   * This is the INSTANTANEOUS loss of strength, which is a different mechanism
   * from the creep rupture above and composes with it rather than replacing
   * it: hot steel is weaker now, AND it fails over time at stresses below even
   * that. See the note in burst-operator.ts on why the creep stress ratio
   * deliberately does NOT use the derated value.
   */
  hotStrength: [number, number][];
  /**
   * Young's modulus at room temperature (Pa).
   *
   * This is here because the elastic-buckling branch of a collapse pressure
   * scales with E, and that branch was being evaluated with a hard-coded
   * 200 GPa "for steel" inside a function that already took a material
   * argument. Alloy 800H is 196 GPa cold and nearer 150 GPa at 800 C, so a
   * hot duct under external pressure was getting the wrong number twice over:
   * wrong alloy and wrong temperature.
   */
  elasticModulus: number;
  /** Poisson's ratio (-). Enters collapse through 1/(1 - nu^2), so it is
   *  worth a few percent, not a factor. Essentially independent of
   *  temperature for these alloys, so there is no retention table for it. */
  poissonRatio: number;
  /**
   * Young's modulus at temperature as a fraction of `elasticModulus`, in the
   * same (degrees C, factor) shape as `hotStrength` above, so
   * interpolateHotStrength serves it unchanged.
   *
   * This is the Eurocode's k_E,theta, and it is NOT the strength curve. For
   * carbon steel at 700 C, k_y,theta is 0.23 while k_E,theta is 0.13: steel
   * loses stiffness FASTER than it loses strength, because the modulus starts
   * degrading at 100 C while the yield strength holds to 400 C. A shell whose
   * collapse is buckling-governed therefore weakens faster with temperature
   * than the same shell when it is yield-governed, and nothing in a single
   * scalar derating factor can express that.
   */
  modulusRetention: [number, number][];
  /**
   * YIELD strength at temperature as a fraction of the room-temperature
   * `yieldMPa`, same shape again - the Eurocode's k_y,theta (carbon steel) /
   * k_0.2p,theta (austenitic).
   *
   * A sibling of `hotStrength`, not a replacement for it. The two curves drive
   * different failure modes: internal-pressure burst is defined in this model
   * as the wall reaching ULTIMATE, so it derates on `hotStrength`, while the
   * yield branch of an external-pressure collapse is a yield criterion and
   * derates on this one. Keeping both is what lets a single wall carry the
   * right temperature dependence for each of the three ways it can fail
   * (burst, buckle, squash).
   */
  yieldRetention: [number, number][];
  /** Price of this alloy's plate/pipe relative to low-alloy steel, for the
   *  construction cost estimate (cost-estimation.ts). Low-alloy steel = 1. */
  costFactor: number;
  notes: string;
}

export const MATERIALS: Record<StructuralMaterial, MaterialCreepData> = {
  // SA-533B-class pressure-vessel steel. The original hard-coded correlation.
  // Anchors: s=0.22 at 811 K ruptures in ~1000 h; s=0.027 at 1273 K in ~6 min.
  'low-alloy-steel': {
    label: 'Low-alloy steel (SA-533B)',
    lmC: 20,
    lmA: 14660,
    lmB: 6074,
    ultimateMPa: 550,
    // SA-533 B Cl.1 minimum: S_m = 183 MPa (the ASME tabulated 184), VIII 157
    yieldMPa: 345,
    // 75 ft-lb: the unirradiated upper-shelf minimum in 10 CFR 50 App. G
    charpyJ: 102,
    serviceLimitK: 700,
    costFactor: 1,
    // EN 1993-1-2 Table 3.1, k_y,theta for carbon structural steel - the code
    // table, not a fit. Reaches zero at 1200 C (molten-adjacent); the same
    // curve covers A615 reinforcing bar (EN 1992-1-2 Table 3.2a, hot rolled
    // class N, which is numerically identical to it).
    //
    // SAY IT OUT LOUD: k_y,theta is the EFFECTIVE YIELD ratio, not an ultimate
    // ratio, so this row is a stand-in and not the thing the field asks for.
    // Unlike the stainless row above - which had an actual ultimate column
    // (k_u,theta) available in Annex C and was simply reading the wrong one -
    // EN 1993-1-2 tabulates no ultimate-strength column for carbon steel at
    // all. The fire code is written entirely around effective yield at 2%
    // strain, because a fire limit state is a deflection problem; there is
    // nothing to switch to.
    //
    // Left as k_y,theta deliberately, and it is a far better stand-in here than
    // it was for the austenitic: carbon steel's UTS actually RISES slightly
    // through the blue-brittleness range (~200-300 C) where k_y is held flat at
    // 1.00, and above ~600 C yield and ultimate converge as work hardening
    // disappears, so the two curves only really part company over a band where
    // this one errs on the safe side. ASME II-D Table U would give a sourced
    // ultimate for SA-533B but stops around 370 C, nowhere near the 1200 C this
    // table has to reach, so adopting it would mean splicing two bases together
    // - a judgement call, not a data fix. Raise it with Erick before doing it.
    hotStrength: [
      [20, 1.00], [400, 1.00], [500, 0.78], [600, 0.47], [700, 0.23],
      [800, 0.11], [900, 0.06], [1000, 0.04], [1100, 0.02], [1200, 0.00],
    ],
    // ASME II-D Table TM-1, carbon steel: 200 GPa at room temperature.
    elasticModulus: 200e9,
    poissonRatio: 0.3,
    // EN 1993-1-2 Table 3.1, k_E,theta for carbon structural steel. Note where
    // this parts company with the strength row above: the modulus is already
    // down to 0.70 at 400 C where the yield strength is still at 1.00, and by
    // 700 C it is 0.13 against the yield's 0.23. Stiffness goes first.
    modulusRetention: [
      [20, 1.00], [100, 1.00], [200, 0.90], [300, 0.80], [400, 0.70],
      [500, 0.60], [600, 0.31], [700, 0.13], [800, 0.09], [900, 0.0675],
      [1000, 0.045], [1100, 0.0225], [1200, 0.00],
    ],
    // EN 1993-1-2 Table 3.1, k_y,theta. Numerically identical to `hotStrength`
    // above, and deliberately written out rather than aliased to it: the
    // Eurocode gives carbon steel no separate ultimate-strength column, so
    // that row was sourced from k_y,theta as the best available stand-in. If
    // an ultimate curve for SA-533B is ever found, `hotStrength` changes and
    // this one must not follow it.
    yieldRetention: [
      [20, 1.00], [400, 1.00], [500, 0.78], [600, 0.47], [700, 0.23],
      [800, 0.11], [900, 0.06], [1000, 0.04], [1100, 0.02], [1200, 0.00],
    ],
    notes: 'PWR/BWR pressure boundary. Loses strength fast above ~700 K.',
  },

  // Type 304/304H austenitic stainless. Between low-alloy steel and 800H.
  // Anchors (304H): 10,000 h rupture ~45 MPa at 973 K and ~19 MPa at 1073 K,
  // sigma_u ~ 515 MPa, C = 15.
  //   973*(15+4)  = 18487 = A + B*log10(515/45)  -> A + 1.0585*B
  //   1073*(15+4) = 20387 = A + B*log10(515/19)  -> A + 1.4330*B
  //   => B = 5074, A = 13116
  // Check: 100,000 h at 1023 K predicts LMP 20767 vs 20460 actual (1.5% high).
  // NOTE the ordering this has to reproduce: 304H and 800H are comparable up
  // to ~800 K, but 800H pulls decisively ahead above it (5.5x the rupture life
  // at 1173 K). An earlier fit here used an over-optimistic 60 MPa anchor and
  // made 304H beat 800H everywhere, which is backwards - 800H exists precisely
  // because austenitic stainless runs out of creep strength (and oxidation
  // resistance) in that range.
  'stainless-304': {
    label: 'Stainless 304H',
    lmC: 15,
    lmA: 13116,
    lmB: 5074,
    ultimateMPa: 515,
    // SA-240/312 304H minimum: yield-governed, S = 137 MPa under either code
    yieldMPa: 205,
    // ~150 ft-lb at room temperature, annealed (Jacquet 304/304L data sheet)
    charpyJ: 200,
    serviceLimitK: 1090,
    // ~$8/kg against ~$4/kg for SA-533B plate
    costFactor: 2,
    // EN 1993-1-2 Annex C Table C.1, k_u,theta (f_u,theta/f_u) for 1.4301 - the
    // code table. Austenitic stainless starts losing ultimate strength
    // immediately (0.87 by 100 C) but holds far more of it at red heat than
    // carbon steel does, which is the right ordering.
    //
    // k_u,theta IS the ultimate column, and naming it precisely matters here
    // because this row carried the wrong one until now. Table C.1 has four
    // factors and only one of them is f_u,theta/f_u:
    //   k_E,theta     = E_theta/E            -> modulusRetention below
    //   k_0.2p,theta  = f_0.2p,theta/f_y     -> yieldRetention below
    //   k_u,theta     = f_u,theta/f_u        -> THIS row
    //   k_2,theta     = strength at 2% total strain, which is a design value
    //                   for fire limit states and not a retention ratio at all
    // This row used to hold the k_0.2p,theta column while citing "k_2,theta",
    // so every stainless burst pressure in the model was being derated on the
    // PROOF curve. Since burst is defined as the wall reaching ultimate (see
    // ultimateMPa), and the Larson-Miller fits are normalised to that same
    // ultimate, the proof curve was the wrong input twice over.
    //
    // The two columns diverge most in the middle of the range - 0.72 vs 0.60 at
    // 400 C, a fifth of the wall's capacity - and converge at 800 C and above,
    // where work hardening has gone and UTS collapses onto proof strength.
    hotStrength: [
      [20, 1.00], [100, 0.87], [200, 0.77], [300, 0.73], [400, 0.72],
      [500, 0.67], [600, 0.58], [700, 0.43], [800, 0.27], [900, 0.15],
      [1000, 0.07], [1100, 0.03], [1200, 0.00],
    ],
    // ASME II-D Table TM-1, austenitic stainless: 195 GPa at room temperature
    // - slightly softer than carbon steel, not stiffer, which surprises people.
    elasticModulus: 195e9,
    poissonRatio: 0.3,
    // EN 1993-1-2 Annex C Table C.1, k_E,theta for 1.4301. Unlike carbon
    // steel, austenitic stainless loses stiffness GENTLY and nearly linearly
    // to 700 C (0.71) before falling off a cliff - which is the other half of
    // why it is used hot.
    modulusRetention: [
      [20, 1.00], [100, 0.96], [200, 0.92], [300, 0.88], [400, 0.84],
      [500, 0.80], [600, 0.76], [700, 0.71], [800, 0.63], [900, 0.45],
      [1000, 0.20], [1100, 0.10], [1200, 0.00],
    ],
    // EN 1993-1-2 Annex C Table C.1, k_0.2p,theta (proof strength) for 1.4301.
    // These numbers were previously duplicated into `hotStrength` as well,
    // which is the bug that row now documents; they are correct HERE, where a
    // 0.2% proof ratio is exactly what the hoop-yield collapse branch wants.
    // The two rows are no longer identical, and they must not be re-merged:
    // austenitic stainless keeps a much larger margin between proof and
    // ultimate when hot than carbon steel does, which is the whole reason the
    // Eurocode tabulates both columns for it.
    yieldRetention: [
      [20, 1.00], [100, 0.82], [200, 0.68], [300, 0.64], [400, 0.60],
      [500, 0.54], [600, 0.49], [700, 0.40], [800, 0.27], [900, 0.14],
      [1000, 0.06], [1100, 0.03], [1200, 0.00],
    ],
    notes: 'General high-temperature service; oxidation-limited around 1090 K.',
  },

  // Alloy 800H (UNS N08810) - Fe-Ni-Cr, the standard HTGR hot-duct liner and
  // helical SG tube material, ASME qualified to 1173 K.
  // Anchors: 10,000 h rupture ~28 MPa at 1073 K and ~12 MPa at 1173 K,
  // sigma_u ~ 500 MPa, C = 15.
  //   1073*(15+4) = 20387 = A + B*log10(500/28)  -> A + 1.2518*B
  //   1173*(15+4) = 22287 = A + B*log10(500/12)  -> A + 1.6198*B
  //   => B = 5163, A = 13923
  // Check: 100,000 h at 973 K predicts LMP 19323 vs 19460 actual (0.7% low).
  'alloy-800h': {
    label: 'Alloy 800H',
    lmC: 15,
    lmA: 13923,
    lmB: 5163,
    ultimateMPa: 500,
    // SB-407 800H minimum ~170: yield-governed, S = 113 MPa under either code
    yieldMPa: 170,
    // Annealed Alloy 800 plate, 106-108 ft-lb (Special Metals alloy 800
    // bulletin, Table 10); 800H itself is not tabulated annealed
    charpyJ: 145,
    serviceLimitK: 1173,
    // Nickel alloy, ~$30/kg
    costFactor: 7.5,
    // WEAKEST-SOURCED CURVE HERE. There is no Eurocode table for 800H, so
    // these are typical hot tensile values from the Special Metals Incoloy
    // 800H/800HT datasheet, normalised to that dataset's own 21 C UTS
    // (517 MPa) rather than to the ASME minimum above - so the ratio is
    // self-consistent even though the absolute numbers come from a different
    // basis than ultimateMPa. Typical values, not code minima: replace with
    // ASME II-D Table U if a qualified number is ever needed.
    hotStrength: [
      [21, 1.00], [93, 0.97], [204, 0.93], [316, 0.91], [427, 0.90],
      [538, 0.87], [649, 0.77], [760, 0.58], [871, 0.38], [982, 0.22],
      [1093, 0.145], [1300, 0.00],
    ],
    // Special Metals Incoloy 800H/800HT datasheet: dynamic modulus of
    // elasticity 196 GPa and Poisson's ratio 0.339 at 21 C.
    elasticModulus: 196e9,
    poissonRatio: 0.339,
    // THE WEAKEST-SOURCED CURVES IN THIS FILE, same caveat as the hot-strength
    // row above and for the same reason: there is no Eurocode table for 800H.
    // Both of these are read off the Special Metals Incoloy 800H/800HT
    // datasheet's hot-property curves and normalised to that dataset's own
    // 21 C values (196 GPa modulus, ~205 MPa annealed yield) rather than to
    // the ASME minimum `yieldMPa` above - so each ratio is self-consistent
    // within its own basis even though the absolute numbers are not. Typical
    // values, not code minima: replace with ASME II-D Table TM-4 (modulus) and
    // Table Y-1 (yield) if a qualified number is ever needed.
    //
    // The shape is the alloy's selling point and is what matters here: 800H
    // keeps ~75% of its stiffness and ~60% of its yield at 760 C, where carbon
    // steel has 13% and 23%.
    modulusRetention: [
      [21, 1.00], [93, 0.97], [204, 0.94], [316, 0.91], [427, 0.88],
      [538, 0.84], [649, 0.80], [760, 0.755], [871, 0.71], [982, 0.63],
      [1093, 0.54], [1300, 0.00],
    ],
    yieldRetention: [
      [21, 1.00], [204, 0.83], [316, 0.78], [427, 0.75], [538, 0.73],
      [649, 0.68], [760, 0.61], [871, 0.44], [982, 0.27], [1093, 0.15],
      [1300, 0.00],
    ],
    notes: 'HTGR hot-duct liner and helical SG tubing. ASME qualified to 1173 K.',
  },
};

export const DEFAULT_MATERIAL: StructuralMaterial = 'low-alloy-steel';

/**
 * Whose heat capacity, conductivity and density a structural alloy has.
 * Alloy 800H goes with the austenitic steels: both have a conductivity that
 * rises with temperature and no magnetic transition, and they differ from
 * each other by far less than either does from carbon steel.
 */
export function thermalMaterialOf(material: string | undefined): 'carbon-steel' | 'stainless-steel' {
  return resolveMaterial(material) === 'low-alloy-steel' ? 'carbon-steel' : 'stainless-steel';
}

/**
 * Interpolate a (degrees C, factor) hot-strength table at wall temperature
 * `tempK`, returning the fraction of room-temperature ultimate strength the
 * wall still has.
 *
 * Below the table's first point the factor is its first value (1.0 for every
 * table here - nothing gets STRONGER when cold in this model). Above the last
 * point it is the last value, which every table ends at zero for: steel that
 * hot carries no pressure at all, so a wall there fails on the next check
 * rather than being quietly credited with its final tabulated strength.
 *
 * Exported so wall-sizing can reach it for reinforcing bar, which is not a
 * StructuralMaterial but shares the carbon-steel curve.
 */
export function interpolateHotStrength(table: [number, number][], tempK: number): number {
  const tempC = tempK - 273.15;
  if (tempC <= table[0][0]) return table[0][1];
  const last = table[table.length - 1];
  if (tempC >= last[0]) return last[1];
  for (let i = 1; i < table.length; i++) {
    const [t1, f1] = table[i];
    if (tempC <= t1) {
      const [t0, f0] = table[i - 1];
      return f0 + (f1 - f0) * (tempC - t0) / (t1 - t0);
    }
  }
  return last[1];
}

/**
 * Fraction of its room-temperature ultimate strength a wall of `material`
 * retains at `tempK`. Multiplies the burst and collapse pressures, which are
 * both built on `ultimateMPa`.
 */
export function hotStrengthFactor(material: StructuralMaterial, tempK: number): number {
  return interpolateHotStrength(MATERIALS[material].hotStrength, tempK);
}

/**
 * Fraction of its room-temperature YOUNG'S MODULUS a wall of `material`
 * retains at `tempK` - EN 1993-1-2's k_E,theta.
 *
 * Multiplies the ELASTIC-BUCKLING branch of a collapse pressure, which scales
 * linearly with E (both the long-cylinder and the Windenburg-Trilling short
 * forms do). It must not be used on the burst or yield branches: at 700 C
 * carbon steel keeps 0.13 of its stiffness and 0.23 of its yield, so swapping
 * the two makes an error of nearly 2x in whichever direction you got wrong.
 */
export function modulusRetentionFactor(material: StructuralMaterial, tempK: number): number {
  return interpolateHotStrength(MATERIALS[material].modulusRetention, tempK);
}

/**
 * Fraction of its room-temperature YIELD strength a wall of `material` retains
 * at `tempK` - EN 1993-1-2's k_y,theta (k_0.2p,theta for austenitics).
 *
 * Multiplies the hoop-yield branch of a collapse pressure, P = 2 t S_y / D_o.
 */
export function yieldRetentionFactor(material: StructuralMaterial, tempK: number): number {
  return interpolateHotStrength(MATERIALS[material].yieldRetention, tempK);
}

/**
 * Fraction of its room-temperature strength ASTM A615 reinforcing bar retains
 * at `tempK` - EN 1992-1-2 Table 3.2a (hot rolled, class N), which is
 * numerically the same curve EN 1993-1-2 gives for carbon structural steel,
 * so this reads the low-alloy-steel table rather than duplicating it.
 *
 * Rebar is not a StructuralMaterial: nothing is built out of it as a pressure
 * boundary on its own. It gets a function here rather than a MATERIALS entry
 * because what a reinforced concrete wall holds comes from wall-sizing's own
 * cracked-section model, and only the steel's strength-at-temperature is
 * material data. Living here rather than there is what lets the burst check
 * derate a concrete wall without depending on the building model.
 *
 * Rebar is the only thing carrying tension in a concrete wall, so this alone
 * sets how a hot building wall weakens. Concrete's own loss of COMPRESSIVE
 * strength with temperature (~25% by 300 C) is deliberately not modelled: it
 * governs crushing, which the tension-and-bending formulas never solve for.
 *
 * It bites late, by construction rather than by tuning: A615 keeps full
 * strength to 400 C and a shielding wall is metres thick, so only a surface
 * skin ever approaches that - a blowdown into a concrete cavity does not
 * measurably weaken it. A thin steel-plate building, or any wall left sitting
 * in a fire, is where this earns its place.
 */
export function rebarHotStrengthFactor(tempK: number): number {
  return interpolateHotStrength(MATERIALS['low-alloy-steel'].hotStrength, tempK);
}

/** Resolve a material name, falling back loudly-but-safely to the default. */
export function resolveMaterial(name: string | undefined): StructuralMaterial {
  if (!name) return DEFAULT_MATERIAL;
  if (name in MATERIALS) return name as StructuralMaterial;
  console.warn(
    `[Materials] Unknown structural material '${name}' - falling back to ` +
    `${DEFAULT_MATERIAL}. Known: ${Object.keys(MATERIALS).join(', ')}`
  );
  return DEFAULT_MATERIAL;
}
