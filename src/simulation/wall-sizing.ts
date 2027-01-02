/**
 * Pressure-wall sizing: how thick a component's wall is, given what it is
 * rated for. One function for the factory (wall thermal nodes, tube bores,
 * burst pressures), the construction dialogs, the cost estimate and the
 * renderer, so the wall a player is shown is the wall that heats, weighs and
 * bursts.
 *
 * A rating is a DESIGN pressure, the way the codes use the word. Which code
 * sizes the wall follows the component's "nuclear quality assurance" box:
 *
 *   NQA-1  -> ASME Section III, Division 1, Class 1
 *             S = S_m = min(S_u/3, 2 S_y/3), every weld volumetrically
 *             examined (E = 1)
 *     shell on its inside radius   t = P R / (S_m - 0.5 P)      NB-3324.1
 *     pipe/tube on its outside     t = P D_o / 2(S_m + 0.4 P)   NB-3641.1
 *
 *   other  -> ASME Section VIII, Division 1
 *             S = min(S_u/3.5, 2 S_y/3); welded shells spot-radiographed
 *             (E = 0.85), seamless pipe/tube and cast bodies E = 1
 *     shell on its inside radius   t = P R / (S E - 0.6 P)      UG-27(c)(1)
 *     on its outside radius        t = P R_o / (S E + 0.4 P)    App. 1-1
 *
 * Section VIII walls come out a little THICKER than Section III ones for the
 * same material and pressure. That is real: Section III buys its lower
 * margin with design-by-analysis, full examination and QA.
 *
 * The wall then bursts where its hoop stress reaches the material's ultimate
 * strength (factory.ts initializeBurstStates): ~3x design for Section III,
 * ~4x for Section VIII.
 *
 * Allowables are room-temperature values. Design temperature is not a
 * component property, so the code's derating with temperature (and, in the
 * creep range, its switch to rupture-governed allowables) is not applied -
 * creep itself is modelled directly instead (materials.ts).
 */

import { MATERIALS, StructuralMaterial, resolveMaterial } from './materials';
import { SOLID_DENSITY } from './solid-properties';

export type DesignCode = 'section-iii' | 'section-viii';

/** The code a component is designed to: NQA-1 means Section III. */
export function designCodeFor(nqa1: boolean | undefined): DesignCode {
  return nqa1 ? 'section-iii' : 'section-viii';
}

/** Allowable design stress (Pa) for a material under a design code. */
export function designStress(material: StructuralMaterial, code: DesignCode): number {
  const m = MATERIALS[material];
  const ultimateDivisor = code === 'section-iii' ? 3 : 3.5;
  return Math.min(m.ultimateMPa / ultimateDivisor, (2 / 3) * m.yieldMPa) * 1e6;
}

/**
 * How the wall is made: a WELDED plate shell (vessels, tanks, HX shells) or a
 * SEAMLESS one (pipe, tube, cast valve and pump bodies). Only matters for the
 * Section VIII joint efficiency.
 */
export type WallForm = 'welded' | 'seamless';

export function jointEfficiency(code: DesignCode, form: WallForm): number {
  if (code === 'section-iii') return 1;
  return form === 'welded' ? 0.85 : 1;
}

/**
 * Minimum wall for a shell of this diameter (m), whatever it holds: the
 * thickness that survives being fabricated, lifted and supported. A smooth
 * fit through practice rather than a code rule (Section VIII's UG-16 floor
 * of 1.5 mm is size-independent and far too thin for a large vessel):
 *
 *   t_min = 7 mm * sqrt(D / 1 m)
 *
 *   19 mm tube ~1.0 mm (commercial SG tubing runs 1.0-1.2 mm),
 *   0.4 m pump body ~4.4 mm, 2 m shell ~10 mm (TEMA's minimum for exchanger
 *   shells of that size is 8-13 mm), 20 m tank ~31 mm - heavier than an
 *   API 650 atmospheric tank (6-10 mm on stiffening rings) but still able to
 *   take full vacuum, which an unstiffened shell this model can describe
 *   needs. Grows with sqrt(D) because a wall's own stiffness against
 *   denting and ovalisation scales with t/D while the loads that dent it do
 *   not grow as fast as D.
 */
export function minimumWallThickness(diameter: number): number {
  return 0.007 * Math.sqrt(diameter);
}

export interface WallSpec {
  /** Design pressure, bar (gauge). */
  pressureBar: number;
  /** The diameter the rating is applied on, m. */
  diameter: number;
  /** Whether `diameter` is the bore (shells, valve/pump bodies) or the
   *  outside (tubes and pipe specified by OD). */
  measuredOn: 'inner' | 'outer';
  material?: string;
  nqa1?: boolean;
  form: WallForm;
  /** For error messages. */
  label?: string;
}

/**
 * Wall thickness (m): the code's pressure thickness, or the handling
 * minimum where that is thicker (an atmospheric tank is not paper).
 *
 * Throws when the design pressure cannot be carried by any thickness of this
 * material under this code - the inside-radius formulas run out of
 * denominator at P = S_m/0.5 (III) or SE/0.6 (VIII), around 2000-4000 bar
 * for steels. A thick-wall (Lame) design is what such a vessel would need.
 */
export function designWallThickness(spec: WallSpec): number {
  const material = resolveMaterial(spec.material);
  const code = designCodeFor(spec.nqa1);
  const S = designStress(material, code);
  const E = jointEfficiency(code, spec.form);
  const P = spec.pressureBar * 1e5;
  const D = spec.diameter;
  let t: number;
  if (spec.measuredOn === 'outer') {
    t = code === 'section-iii'
      ? P * D / (2 * (S + 0.4 * P))
      : P * (D / 2) / (S * E + 0.4 * P);
  } else {
    const denom = code === 'section-iii' ? S - 0.5 * P : S * E - 0.6 * P;
    if (!(denom > 0)) {
      throw new Error(
        `[WallSizing] ${spec.label ?? 'component'}: ${spec.pressureBar} bar is beyond what a ` +
        `${MATERIALS[material].label} cylinder can be designed for under ` +
        `${code === 'section-iii' ? 'Section III' : 'Section VIII'} (allowable ` +
        `${(S / 1e6).toFixed(0)} MPa). Lower the rating.`);
    }
    t = P * (D / 2) / denom;
  }
  // The handling minimum is set on the outside diameter for both forms
  const outer = spec.measuredOn === 'outer' ? D : D + 2 * t;
  return Math.max(t, minimumWallThickness(outer));
}

/**
 * The highest design pressure (bar, gauge) the shell formulas above can be
 * trusted for with this material, code and wall form. They are thin-shell
 * formulas: the codes allow them only while the wall is no more than half
 * the inside radius - UG-27(c)(1) states it as t <= R/2 or P <= 0.385 SE.
 * Past that the hoop stress is no longer close to uniform through the wall
 * and a thick-wall (Lame) design is needed, which this model does not do.
 *
 * Setting t = R_i/2 in each formula:
 *   Section VIII, inside or outside radius   P = S E / 2.6
 *   Section III shell on its inside radius    P = S_m / 2.5
 *   Section III pipe/tube on its outside      P = S_m / 2.6
 *
 * Well below the point where the denominators run out (designWallThickness
 * only throws there), so a rating above this still sizes a wall - just not
 * one the code would accept.
 */
export function maxDesignPressureBar(spec: {
  material?: string; nqa1?: boolean; form: WallForm; measuredOn: 'inner' | 'outer';
}): number {
  const material = resolveMaterial(spec.material);
  const code = designCodeFor(spec.nqa1);
  const SE = designStress(material, code) * jointEfficiency(code, spec.form);
  const divisor = code === 'section-iii' && spec.measuredOn === 'inner' ? 2.5 : 2.6;
  return SE / divisor / 1e5;
}

/** The most any material/code combination allows for this kind of wall -
 *  the static ceiling a dialog field can offer before the per-material
 *  check (maxDesignPressureBar) applies. */
export function maxDesignPressureAnyMaterialBar(form: WallForm, measuredOn: 'inner' | 'outer'): number {
  let best = 0;
  for (const material of Object.keys(MATERIALS)) {
    for (const nqa1 of [true, false]) {
      best = Math.max(best, maxDesignPressureBar({ material, nqa1, form, measuredOn }));
    }
  }
  return best;
}

/*
 * ---------------------------------------------------------------------------
 * Containment / building walls
 * ---------------------------------------------------------------------------
 *
 * Concrete carries no tension: once a wall under internal pressure cracks,
 * every newton of the membrane and bending tension is carried by its steel
 * (ASME III Division 2 / ACI 359 cracked-section design). `steelFraction` is
 * the steel's share of the wall cross-section; the rest is concrete, which
 * adds mass, shielding and compression capacity but no strength against
 * pressure. A wall with no steel cannot be rated for any pressure at all.
 *
 * The steel comes in one of two forms:
 *
 *   plate  - welded steel plate (a free-standing steel containment, a liner
 *            counted structurally, steel-concrete composite faceplates).
 *            Plate is biaxial: one sheet carries hoop and meridional stress
 *            together. It is sized exactly as the pressure-vessel shells
 *            above, by the building's material and NQA-1 box (Section III
 *            vs VIII), on the steel thickness f*t. At f = 1 the building IS
 *            a big welded vessel with an open-air outside.
 *   rebar  - reinforcing bar (ASTM A615 Grade 60: f_y 414 MPa, f_u 620 MPa)
 *            in a reinforced concrete wall. Bars carry load only along their
 *            own axis, so the steel is split between the two directions in
 *            proportion to the demand (a cylinder's hoop needs twice its
 *            meridional). Division 2 limits rebar to 0.9 f_y under the
 *            factored load, and the factored load for pressure is 1.5 P_a
 *            (CC-3422, CC-3230): 0.6 f_y = 248 MPa at the design pressure.
 *            The membrane force is exact equilibrium (N = P R_i), with no
 *            thick-wall correction - there is no solid wall to have a
 *            through-thickness stress gradient.
 *
 * Geometry: a cylinder is a shell with a hemispherical dome (a flat roof
 * cannot carry pressure in membrane action; real cylindrical containments
 * all have domes; the simulated free volume does not count the dome's).
 * A rectangular building is six flat panels with fixed edges carrying the
 * pressure in two-way plate bending (Roark, Table 11.4 case 8, all edges
 * fixed, max moment at the middle of a long edge) plus the in-plane tension
 * each panel takes from the panels around it - which is why big flat walls
 * make poor pressure boundaries.
 *
 * Validity: the same rule as the vessels - a curved wall at most half its
 * inside radius - and for flat panels the plate formulas' own range, a
 * thickness at most a quarter of the panel's shorter side (Roark).
 *
 * No minimum thickness: the wall is what the pressure needs.
 */

export type BuildingSteelForm = 'plate' | 'rebar';

/** ASTM A615 Grade 60 reinforcing bar. */
const REBAR_YIELD = 414e6;     // Pa
const REBAR_ULTIMATE = 620e6;  // Pa
/** The share of a rebar wall's burst load at which its bars yield. */
export const REBAR_YIELD_SHARE = REBAR_YIELD / REBAR_ULTIMATE;
/** Rebar stress at the DESIGN pressure: 0.9 f_y under 1.5x the pressure. */
const REBAR_DESIGN_STRESS = 0.9 * REBAR_YIELD / 1.5;

/**
 * Thickness (m) of individual faces, where a building's faces are not all the
 * same - which is the normal case for anything built for shielding rather
 * than for pressure.
 *
 * A real structure's faces differ by a lot and the THINNEST one decides when
 * it lets go, so an averaged wall can credit a building with strength no face
 * of it has. A reactor cavity is the case that forces this: its outer walls
 * are metres of shielding concrete, its division walls a little less, and its
 * ceiling a slab a fraction of that. Averaging those gives a figure several
 * times what the ceiling alone will take, which is the wrong answer by a
 * margin that matters.
 *
 * Any face left out falls back to the building's single `wallThickness`, so
 * nothing has to be filled in to keep working. `roof` means the dome on a
 * cylinder.
 *
 * Rectangle faces are named for the direction they FACE, so `north` and
 * `south` are the two walls that span the `width`, and `east`/`west` span
 * the `length`. (Which compass direction the drawing calls them is the
 * author's business; what matters is that opposite faces can differ.)
 */
export interface BuildingFaceThicknesses {
  north?: number;
  south?: number;
  east?: number;
  west?: number;
  roof?: number;
}

/** Concrete under a building's footprint where the design does not say (m). */
export const DEFAULT_BASEMAT_THICKNESS = 3;

export interface BuildingSpec {
  shape?: string;            // 'cylinder' (default) | 'rectangle'
  diameter?: number;         // m, cylinder
  width?: number;            // m, rectangle
  length?: number;           // m, rectangle
  height: number;            // m
  steelFraction: number;     // 0-1 share of the wall cross-section that is steel
  steelForm?: BuildingSteelForm;
  material?: string;         // plate only
  nqa1?: boolean;            // plate only: Section III vs VIII
  label?: string;
  /** The single wall thickness, when the building has one. Also the fallback
   *  for any face `faceThickness` leaves out. */
  wallThickness?: number;
  faceThickness?: BuildingFaceThicknesses;
  /** Rings welded round the outside of a round plate shell, at most this far apart (m); 0 or absent = none. */
  ringSpacing?: number;
  /**
   * Faces that border ANOTHER MODELLED ROOM rather than the outside, and so
   * are not this room's to fail: the slab between two rooms of one building.
   *
   * They are excluded rather than given a thickness because a building's
   * burst check compares its faces against its CONTAINER - the outdoors, for
   * an uncontained building - and a shared slab carries only the difference
   * between the rooms either side of it. Judging it against the outdoors
   * would fail it at the full gauge pressure when it may be carrying almost
   * nothing. Leaving it out of both rooms means no one claims it, which is
   * right until the face-by-face differential exists to judge it properly.
   */
  internalFaces?: string[];
}

/** The building fields a component carries, as a sizing spec. Pre-model
 *  saves have no steel form: they were concrete containments, so rebar. */
export function buildingSpecOf(b: any): BuildingSpec {
  return {
    shape: b.shape ?? b.buildingShape, diameter: b.diameter, width: b.width, length: b.length,
    height: b.height, steelFraction: b.steelFraction, steelForm: b.steelForm ?? 'rebar',
    material: b.material, nqa1: b.nqa1, label: b.label ?? b.name ?? b.id,
    wallThickness: b.wallThickness, faceThickness: b.faceThickness,
    ringSpacing: b.ringSpacing,
  };
}

/** Density (kg/m3) of a building's walls and slabs: steel and concrete by
 *  their shares of the cross-section. */
export function buildingWallDensity(steelFraction: number): number {
  return steelFraction * SOLID_DENSITY['carbon-steel'] + (1 - steelFraction) * SOLID_DENSITY['concrete'];
}

interface SteelBasis { S: number; ultimate: number; c: number; plate: boolean }

/** The steel's stress at design (S, already times any joint efficiency),
 *  its ultimate, and the shell formula's thick-wall coefficient. */
function steelBasis(spec: BuildingSpec, atUltimate: boolean): SteelBasis {
  if ((spec.steelForm ?? 'rebar') === 'rebar') {
    const S = atUltimate ? REBAR_ULTIMATE : REBAR_DESIGN_STRESS;
    return { S, ultimate: REBAR_ULTIMATE, c: 0, plate: false };
  }
  const material = resolveMaterial(spec.material);
  const code = designCodeFor(spec.nqa1);
  const E = jointEfficiency(code, 'welded');
  const ultimate = MATERIALS[material].ultimateMPa * 1e6;
  return {
    S: atUltimate ? ultimate * E : designStress(material, code) * E,
    ultimate, plate: true,
    // UG-27 0.6P / NB-3324.1 0.5P - none at ultimate (Barlow on the bore)
    c: atUltimate ? 0 : (code === 'section-iii' ? 0.5 : 0.6),
  };
}

function checkSteel(spec: BuildingSpec): number {
  const f = spec.steelFraction;
  if (!(f > 0 && f <= 1)) {
    throw new Error(
      `[WallSizing] building '${spec.label ?? '?'}': steel fraction ${f} - concrete carries no ` +
      `tension, so a pressure-rated wall needs some steel (0 < fraction <= 1).`);
  }
  return f;
}

/** Fixed-edge rectangular plate under uniform pressure q, short side b,
 *  long side a: Roark's max stress sigma = beta1 q b^2 / t^2 at the middle
 *  of a long edge, i.e. a moment per unit length M = beta1 q b^2 / 6. */
const ROARK_FIXED: Array<[number, number]> = [
  [1.0, 0.3078], [1.2, 0.3834], [1.4, 0.4356], [1.6, 0.4680], [1.8, 0.4872], [2.0, 0.4974], [Infinity, 0.5],
];
function roarkBeta1(aOverB: number): number {
  for (let i = 1; i < ROARK_FIXED.length; i++) {
    const [r1, b1] = ROARK_FIXED[i];
    if (aOverB <= r1) {
      const [r0, b0] = ROARK_FIXED[i - 1];
      if (!Number.isFinite(r1)) {
        // 2 -> infinity: approach 0.5 as 1 - b/a vanishes
        return b0 + (b1 - b0) * (1 - 2 / aOverB);
      }
      return b0 + (b1 - b0) * (aOverB - r0) / (r1 - r0);
    }
  }
  return 0.5;
}

interface Panel { b: number; a: number; N: number; area: number }

/** The panels of a rectangular building at pressure P (Pa): spans and the
 *  in-plane tension (N/m) each takes from the pressure on its neighbours. */
function rectanglePanels(spec: BuildingSpec, P: number): { walls: Panel[]; roof: Panel } {
  const W = spec.width ?? 40, L = spec.length ?? 40, H = spec.height;
  // Roof uplift P W L hangs on the wall perimeter; end walls pull on the
  // side walls; wall pressure pulls the roof's edges
  const vertical = P * W * L / (2 * (W + L));
  const panel = (s1: number, s2: number, N: number, count: number): Panel =>
    ({ b: Math.min(s1, s2), a: Math.max(s1, s2), N, area: count * s1 * s2 });
  return {
    walls: [
      panel(H, L, Math.max(P * W / 2, vertical), 2),
      panel(H, W, Math.max(P * L / 2, vertical), 2),
    ],
    roof: panel(W, L, P * H / 2, 1),
  };
}

/**
 * The four walls and the roof as individual faces at pressure P, each with
 * the thickness it HAS - its own from `faceThickness`, or the fallback.
 *
 * Same spans and same in-plane tensions as rectanglePanels above, which sizes
 * a uniform building; this splits the pairs so opposite faces can differ. A
 * wall spanning `width` carries the tension from the pressure on the `length`
 * walls, and vice versa - that is why the two tensions look swapped.
 */
function rectangleFaces(
  spec: BuildingSpec, P: number, fallbackWall: number, fallbackRoof: number
): Array<{ name: string; panel: Panel; has: number }> {
  const W = spec.width ?? 40, L = spec.length ?? 40, H = spec.height;
  const vertical = P * W * L / (2 * (W + L));
  const panel = (s1: number, s2: number, N: number): Panel =>
    ({ b: Math.min(s1, s2), a: Math.max(s1, s2), N, area: s1 * s2 });
  const ft = spec.faceThickness ?? {};
  const acrossWidth = panel(H, W, Math.max(P * L / 2, vertical));
  const acrossLength = panel(H, L, Math.max(P * W / 2, vertical));
  const internal = new Set(spec.internalFaces ?? []);
  return ([
    { name: 'north', panel: acrossWidth, has: ft.north ?? fallbackWall },
    { name: 'south', panel: acrossWidth, has: ft.south ?? fallbackWall },
    { name: 'east', panel: acrossLength, has: ft.east ?? fallbackWall },
    { name: 'west', panel: acrossLength, has: ft.west ?? fallbackWall },
    { name: 'roof', panel: panel(W, L, P * H / 2), has: ft.roof ?? fallbackRoof },
  ] as Array<{ name: string; panel: Panel; has: number }>).filter(f => !internal.has(f.name));
}

/**
 * Concrete's compressive strength (Pa). GENERIC - 4000 psi (27.6 MPa) is the
 * ordinary structural grade and the usual default when a drawing does not say;
 * safety-related nuclear concrete is often specified at 5000 psi, so this is
 * the conservative end. It enters only through the shear capacity below.
 *
 * This is the FIRST place in the building model where concrete carries
 * anything. Everywhere else the premise holds that it takes no tension and
 * the rebar carries all of it - which is right for flexure and membrane
 * action. Shear is different: it is resisted by aggregate interlock and the
 * uncracked compression zone, i.e. by the concrete, and a wall with no
 * stirrups through its thickness has nothing else to resist it with. Shield
 * walls do not have stirrups.
 */
const CONCRETE_COMPRESSIVE_STRENGTH = 27.6e6;  // Pa (4000 psi)

/**
 * The pressure (Pa) at which a panel fails in SHEAR at its supports, rather
 * than in bending across its span.
 *
 * Why this exists. Flexural capacity grows as the SQUARE of thickness and
 * shear capacity only linearly, so a wall thick enough relative to its span
 * stops being a plate in bending and becomes a deep member that punches
 * through at its edges. Roark's flat-plate formulas assume the opposite -
 * thin plate, transverse shear negligible - and the model used to refuse any
 * face thicker than a quarter of its own span rather than report a number
 * from outside their range. That refusal blocked real geometry: a 4.95 m tall
 * compartment with a 2.59 m wall, which is an ordinary thing for a shielding
 * structure to be.
 *
 * Taking the smaller of the two capacities replaces the refusal with an
 * answer, and does it without a threshold: both are smooth in thickness and
 * span, flexure overtakes shear from below as the wall thins, and whichever
 * is smaller is the one that governs. Nothing switches at a boundary.
 *
 *   demand    V = P b / 2 per unit width, the reaction at an edge of a
 *             one-way strip. For a two-way panel the load sheds to four
 *             edges and the real reaction is 0.42 - 0.50 P b depending on the
 *             aspect ratio (Roark), so this is the long-panel value and
 *             slightly conservative for a square one.
 *   capacity  ACI 318 one-way shear with no stirrups, V_c = 0.17 sqrt(f'c)
 *             b_w d, on an effective depth d = 0.9 t.
 *
 * For a steel-plate wall the mechanism is the plate's own shear yield rather
 * than concrete's, so it takes 0.6 sigma (von Mises) over the steel's share
 * of the thickness.
 */
function panelShearPressure(
  panel: Panel, thickness: number, f: number, basis: SteelBasis
): number {
  return 2 * shearPerUnitWidth(thickness, f, basis) / panel.b;
}

/** The shear (N/m) a wall or slab carries per metre of its edge. */
function shearPerUnitWidth(thickness: number, f: number, basis: SteelBasis): number {
  return basis.plate
    // Steel shear yield over the plate's own thickness
    ? 0.6 * basis.S * f * thickness
    // ACI 318: V_c = 0.17 sqrt(f'c) b_w d, d = 0.9 t, per metre of width
    : 0.17 * Math.sqrt(CONCRETE_COMPRESSIVE_STRENGTH * 1e-6) * 1e6 * 0.9 * thickness;
}

/** The steel's share of the section working in one direction, and the k in
 *  the bending strength M = k S t^2 per metre of width. */
function bendingSection(f: number, basis: SteelBasis): { phi: number; k: number } {
  // Rebar runs both ways: half the steel per direction
  const phi = basis.plate ? f : f / 2;
  return { phi, k: (phi / 2) * (1 - phi / 2) };  // k = 1/4 for solid plate: S t^2/4 = 1.5 S t^2/6
}

/** Panel thickness (m) for pressure P (Pa) on the steel basis given:
 *  N/(phiN S t) + M/(k S t^2) = 1 with the steel in two face layers. */
function panelThickness(panel: Panel, P: number, f: number, basis: SteelBasis): number {
  const { phi, k } = bendingSection(f, basis);
  const M = roarkBeta1(panel.a / panel.b) * P * panel.b * panel.b / 6;
  const a = panel.N / (phi * basis.S);
  const c = M / (k * basis.S);
  return (a + Math.sqrt(a * a + 4 * c)) / 2;
}

export interface BuildingWalls {
  /** Side wall thickness (m) - the thickest wall panel of a rectangle. */
  wall: number;
  /** Dome (cylinder) or roof (rectangle) thickness, m. */
  roof: number;
  /** Surface areas (m2) the two thicknesses cover: dome = hemisphere. */
  wallArea: number;
  roofArea: number;
  steelVolume: number;     // m3
  concreteVolume: number;  // m3, walls and roof (basemat not included)
}

function cylinderThicknesses(spec: BuildingSpec, P: number, basis: SteelBasis, f: number): { wall: number; roof: number } {
  const R = (spec.diameter ?? 40) / 2;
  if (basis.plate) {
    // The steel layer is a vessel shell; concrete adds bulk around it
    const shellDen = basis.S - basis.c * P;
    const domeDen = 2 * basis.S - (basis.c > 0 ? 0.2 : 0) * P;
    if (!(shellDen > 0)) {
      throw new Error(`[WallSizing] building '${spec.label ?? '?'}': ${P / 1e5} bar is beyond any plate thickness.`);
    }
    return { wall: P * R / shellDen / f, roof: P * R / domeDen / f };
  }
  // Rebar: hoop gets 2/3 of the steel, meridional 1/3 - both then need the
  // same wall. Dome: half each way.
  return { wall: P * R / ((2 / 3) * f * basis.S), roof: P * R / (f * basis.S) };
}

/** A building's walls at its design pressure (bar, gauge). */
export function buildingWalls(spec: BuildingSpec, pressureBar: number): BuildingWalls {
  const f = checkSteel(spec);
  const P = pressureBar * 1e5;
  const basis = steelBasis(spec, false);
  let wall: number, roof: number, wallArea: number, roofArea: number;
  if (spec.shape === 'rectangle') {
    // All four walls are built to the thickest panel's need: one wall
    // thickness is what heats, is drawn and bursts
    const { walls, roof: roofPanel } = rectanglePanels(spec, P);
    wall = Math.max(...walls.map(w => panelThickness(w, P, f, basis)));
    roof = panelThickness(roofPanel, P, f, basis);
    wallArea = walls.reduce((sum, w) => sum + w.area, 0);
    roofArea = roofPanel.area;
  } else {
    const D = spec.diameter ?? 40;
    ({ wall, roof } = cylinderThicknesses(spec, P, basis, f));
    wallArea = Math.PI * D * spec.height;
    roofArea = 2 * Math.PI * (D / 2) ** 2;
  }
  const total = wallArea * wall + roofArea * roof;
  return { wall, roof, wallArea, roofArea, steelVolume: f * total, concreteVolume: (1 - f) * total };
}

/** The highest rating (bar) the wall formulas hold for: a curved wall at
 *  most half its radius, a flat panel at most a quarter of its short span. */
export function maxBuildingDesignPressureBar(spec: BuildingSpec): number {
  if (!(spec.steelFraction > 0)) return 0;
  const f = Math.min(spec.steelFraction, 1);
  const basis = steelBasis(spec, false);
  if (spec.shape !== 'rectangle') {
    // Wall governs (the dome is thinner): t = R/2
    return (basis.plate ? f * basis.S / (2 + f * basis.c) : f * basis.S / 3) / 1e5;
  }
  // Thickness grows monotonically with P: bisect for the first panel to
  // reach a quarter of its short span
  const ok = (P: number) => {
    const { walls, roof } = rectanglePanels(spec, P);
    return [...walls, roof].every(p => panelThickness(p, P, f, basis) <= p.b / 4);
  };
  let lo = 0, hi = basis.S;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    if (ok(mid)) lo = mid; else hi = mid;
  }
  return lo / 1e5;
}

/**
 * The design rating (bar, gauge) a building wall of thickness `wall` carries -
 * buildingWalls run backwards.
 *
 * A real shield structure is sized by what it has to STOP, not by what it has
 * to hold - gamma and neutron attenuation, or seismic load, set the metres of
 * concrete, and the pressure the wall happens to take is a consequence. The
 * thickness is therefore the figure a user actually has for such a building,
 * and this is what it is worth.
 *
 * Bisected rather than solved per shape and form. buildingWalls().wall is
 * monotonic in P for every combination of them - the same property
 * maxBuildingDesignPressureBar already leans on for its rectangle ceiling -
 * so one bracketed search covers plate and rebar, cylinder and rectangle,
 * with no per-case algebra to drift out of step with the forward formulas.
 *
 * The bracket's top is the formula-validity ceiling, so a wall thicker than
 * the model can size is refused loudly rather than quietly reported at the
 * ceiling, which would overstate what it holds.
 */
export function buildingRatingForWall(spec: BuildingSpec, wall: number): number {
  const where = `building '${spec.label ?? '?'}'`;
  if (!(wall > 0)) {
    throw new Error(`[WallSizing] ${where}: wall thickness ${wall} m is not positive.`);
  }
  if (!(spec.steelFraction > 0)) {
    throw new Error(
      `[WallSizing] ${where}: a wall with no steel carries no pressure, so a ` +
      `${wall} m one has no rating. Concrete takes no tension - give it a steel fraction.`);
  }
  const ceiling = maxBuildingDesignPressureBar(spec);
  const thickest = buildingWalls(spec, ceiling).wall;
  if (wall > thickest) {
    throw new Error(
      `[WallSizing] ${where}: a ${wall.toFixed(3)} m wall is thicker than the ` +
      `${thickest.toFixed(3)} m this geometry can be sized for (its ${ceiling.toFixed(2)} bar ` +
      `ceiling, where the thin-wall formulas stop applying). Raise the steel fraction, ` +
      `use plate, or make the building smaller.`);
  }
  let lo = 0, hi = ceiling;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    if (buildingWalls(spec, mid).wall < wall) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Buildings saved before there was a steel form have a wall thickness that
 * nothing used: the simulator sized its own from the rating. This makes the two
 * agree, in place. The rating and the thickness stay as saved and the steel
 * fraction gives way, which leaves the building exactly as strong, since a
 * membrane's strength goes as thickness times steel. A wall too thin for its
 * rating even as solid bar becomes as thick as the rating needs.
 */
export function migrateBuildingWall(b: any): void {
  if (b.steelForm !== undefined || !(b.steelFraction > 0) || !(b.wallThickness > 0) || !(b.pressureRating > 0)) return;
  b.steelForm = 'rebar';
  const sized = (f: number): number => buildingWalls(buildingSpecOf({ ...b, steelFraction: f }), b.pressureRating).wall;
  const needs = sized(b.steelFraction);
  if (Math.abs(needs - b.wallThickness) <= 0.01 * b.wallThickness) return;
  const was = `${b.wallThickness} m and ${(100 * b.steelFraction).toPrecision(3)}% steel`;
  if (sized(1) > b.wallThickness) {
    b.wallThickness = needs;
  } else {
    // Less steel, thicker wall
    let lo = 0, hi = 1;
    for (let i = 0; i < 60; i++) {
      const mid = 0.5 * (lo + hi);
      if (sized(mid) > b.wallThickness) lo = mid; else hi = mid;
    }
    b.steelFraction = hi;
  }
  console.warn(
    `[WallSizing] building '${b.label ?? b.id}' was saved with ${was}, which its ${b.pressureRating} bar rating ` +
    `does not come to (it was being run with a ${needs.toFixed(2)} m wall). It is now ` +
    `${b.wallThickness.toFixed(2)} m and ${(100 * b.steelFraction).toPrecision(3)}% steel, for the same rating.`);
}

/**
 * A round building's wall or dome pushed in from outside, as the single plain shell that
 * is as stiff as it: `thickness` (m) of a material of modulus `E` (Pa), and the
 * hoop force it is crushed at (N per m of height). Pushed in, concrete carries
 * load as well as the steel does. Plate is taken to be on the two faces, which
 * at a steel fraction of 1 is all of it; bars add to the squeezing stiffness of
 * the concrete and not to its bending.
 */
function shellInCompression(spec: BuildingSpec, wall: number, dome: boolean): { E: number; nu: number; thickness: number; crush: number } {
  const f = checkSteel(spec), plate = spec.steelForm === 'plate';
  const steel = MATERIALS[resolveMaterial(plate ? spec.material : undefined)];
  // Bars run each way: two thirds of a cylinder's round it, half of a dome's
  const hoop = plate ? f : dome ? f / 2 : 2 * f / 3, concrete = 1 - f;
  const Ec = 4700e6 * Math.sqrt(CONCRETE_COMPRESSIVE_STRENGTH * 1e-6);   // ACI 318
  const squeeze = (steel.elasticModulus * hoop + Ec * concrete) * wall;
  const core = plate ? concrete ** 3 : 1;
  const bend = (steel.elasticModulus * (1 - core) + Ec * (f < 1 ? core : 0)) * wall ** 3 / 12;
  const thickness = Math.sqrt(12 * bend / squeeze);
  return {
    E: squeeze / thickness, nu: steel.poissonRatio, thickness,
    crush: ((plate ? steel.yieldMPa * 1e6 : REBAR_YIELD) * hoop + CONCRETE_COMPRESSIVE_STRENGTH * concrete) * wall,
  };
}

/** Where a round shell of modulus E (Pa) buckles, pushed in (Pa): the formulas are set out at the factory's wallCollapseBranches. */
export function shellBucklingPressure(E: number, nu: number, diameter: number, thickness: number, length?: number): number {
  const tOverD = thickness / diameter;
  const pLong = (2 * E * Math.pow(tOverD, 3)) / (1 - nu * nu);
  let pElastic = pLong;
  if (length !== undefined && length > 0) {
    const shortDenom = length / diameter - 0.45 * Math.sqrt(tOverD);
    const pShort = shortDenom > 0
      ? 2.42 * E * Math.pow(tOverD, 2.5) / (Math.pow(1 - nu * nu, 0.75) * shortDenom)
      : Infinity;
    pElastic = Math.max(pLong, pShort);
  }
  return pElastic;
}

/** All that a vacuum, or anything short of a flood outside, can push with. */
const RING_LOAD_MAX = 101325;   // Pa
/** A ring is a flat bar on edge this many times as deep as it is thick, which is about as slender as one can be without crippling. */
const RING_SLENDERNESS = 10;

export interface BuildingRings {
  count: number;
  /** Height (m) of wall between one and the next. */
  bay: number;
  depth: number;      // m, outward from the wall
  thickness: number;  // m, up the wall
  volume: number;     // m3 of steel in all of them
}

/**
 * The rings on a round steel shell, or undefined if it has none: a wall that
 * holds an atmosphere without them is not given any. Each is just
 * stiff enough to stay round under the load that buckles the wall between them,
 * or one atmosphere if that is less: P D^3 L / 24 E of second moment, for a free
 * ring going oval, which the wall's own stiffness and the ends' are not
 * counted toward.
 */
export function buildingRings(spec: BuildingSpec, walls: BuildingWalls): BuildingRings | undefined {
  if (spec.shape === 'rectangle' || spec.steelForm !== 'plate' || !spec.ringSpacing) return undefined;
  if (!(spec.ringSpacing > 0)) throw new Error(`[WallSizing] building '${spec.label ?? '?'}': rings ${spec.ringSpacing} m apart.`);
  const bays = Math.ceil(spec.height / spec.ringSpacing - 1e-9), count = bays - 1;
  if (count < 1) return undefined;
  const D = spec.diameter ?? 40, bay = spec.height / bays, c = shellInCompression(spec, walls.wall, false);
  if (shellBucklingPressure(c.E, c.nu, D, c.thickness, spec.height) >= RING_LOAD_MAX) return undefined;
  const load = Math.min(shellBucklingPressure(c.E, c.nu, D, c.thickness, bay), 2 * c.crush / (D + 2 * walls.wall), RING_LOAD_MAX);
  // Bent about the wall it is welded to: thickness x depth^3 / 3
  const I = load * D ** 3 * bay / (24 * MATERIALS[resolveMaterial(spec.material)].elasticModulus);
  const depth = (3 * RING_SLENDERNESS * I) ** 0.25, thickness = depth / RING_SLENDERNESS;
  return { count, bay, depth, thickness, volume: count * Math.PI * (D + 2 * walls.wall + depth) * depth * thickness };
}

/**
 * What a round building holds pushed in from outside (Pa, median strength):
 * buckling, and crushing, each the lesser of its wall and its dome.
 *
 * The wall buckles between its rings, if any, its floors and its ends. A dome
 * is a sphere: 0.25 E (t/R)^2, a fifth of what a perfect one would hold. ASME
 * UG-28(d) allows 0.0625 of it, with about 4 in hand.
 */
export function roundBuildingCollapse(spec: BuildingSpec, walls: BuildingWalls): { elastic: number; yield: number; first: 'wall' | 'dome' } {
  const D = spec.diameter ?? 40, c = shellInCompression(spec, walls.wall, false);
  const rings = buildingRings(spec, walls);
  const bare = shellBucklingPressure(c.E, c.nu, D, c.thickness, spec.height);
  const wall = {
    // (the rings themselves are good for RING_LOAD_MAX at most)
    elastic: rings ? Math.max(bare, Math.min(RING_LOAD_MAX, shellBucklingPressure(c.E, c.nu, D, c.thickness, rings.bay))) : bare,
    yield: 2 * c.crush / (D + 2 * walls.wall),
  };
  if (spec.internalFaces?.includes('roof')) return { ...wall, first: 'wall' };
  const roof = spec.faceThickness?.roof ?? walls.roof, d = shellInCompression(spec, roof, true);
  const dome = { elastic: 0.25 * d.E * (d.thickness / (D / 2)) ** 2, yield: 4 * d.crush / (D + 2 * roof) };
  return {
    elastic: Math.min(wall.elastic, dome.elastic), yield: Math.min(wall.yield, dome.yield),
    first: Math.min(dome.elastic, dome.yield) < Math.min(wall.elastic, wall.yield) ? 'dome' : 'wall',
  };
}

/** Static ceiling for the rating field: solid plate, best material, cylinder. */
export function maxBuildingDesignPressureAnyBar(): number {
  let best = 0;
  for (const material of Object.keys(MATERIALS)) {
    for (const nqa1 of [true, false]) {
      best = Math.max(best, maxBuildingDesignPressureBar({
        height: 1, diameter: 1, steelFraction: 1, steelForm: 'plate', material, nqa1,
      }));
    }
  }
  return best;
}

/**
 * Burst pressure (Pa, gauge) of a building's walls as built: the steel at
 * its ultimate strength (times the drawn strength factor) carrying the
 * membrane tension (Barlow on a plate shell, exact equilibrium for rebar)
 * or the panel's plastic bending plus tension. The weaker of walls and roof.
 */
export function buildingBurstPressure(spec: BuildingSpec, walls: BuildingWalls, strengthFactor: number): number {
  return buildingBurstFace(spec, walls, strengthFactor).pressure;
}

/**
 * The same number, with the face that gives way first.
 *
 * Worth having separately because on a real structure the answer is usually
 * decided by ONE face and it is not the one you would guess: a cavity walled
 * in metres of shielding concrete is still limited by the comparatively thin
 * slab over the top of it. Naming the face turns "the building bursts at 1.3
 * bar" into something a user can act on.
 *
 * Each face is judged on the thickness it HAS - `faceThickness` where the
 * building gives one, the single wall (or the roof) otherwise - against what
 * its own span and the in-plane tension from its neighbours need. The
 * building goes when the first face does, so this is a minimum over faces.
 */
export function buildingBurstFace(
  spec: BuildingSpec, walls: BuildingWalls, strengthFactor: number
): { pressure: number; face: string; mode: 'flexure' | 'shear' | 'membrane' } {
  const f = checkSteel(spec);
  const u = steelBasis(spec, true);
  const sigma = u.S * strengthFactor;
  const ft = spec.faceThickness ?? {};
  if (spec.shape !== 'rectangle') {
    // Axisymmetric: the shell has no distinguishable faces, but the dome is
    // its own piece of structure and can be given its own thickness.
    const R = (spec.diameter ?? 40) / 2;
    const tDome = ft.roof ?? walls.roof;
    const shell = u.plate
      ? sigma * (f * walls.wall) / (R + f * walls.wall)
      : (2 / 3) * f * sigma * walls.wall / R;
    const dome = u.plate
      ? 2 * sigma * (f * tDome) / (R + f * tDome)
      : f * sigma * tDome / R;
    return shell <= dome
      ? { pressure: shell, face: 'shell', mode: 'membrane' }
      : { pressure: dome, face: 'dome', mode: 'membrane' };
  }
  for (const face of rectangleFaces(spec, 1, walls.wall, walls.roof)) {
    if (!(face.has > 0)) {
      throw new Error(
        `[WallSizing] building '${spec.label ?? '?'}': face '${face.name}' has ` +
        `thickness ${face.has} - a face with no thickness carries nothing.`);
    }
  }
  const basis = { ...u, S: sigma };
  // Which face needs more thickness than it has, at pressure P - the FLEXURAL
  // criterion, across the span
  const firstToFail = (P: number): string | undefined => {
    for (const face of rectangleFaces(spec, P, walls.wall, walls.roof)) {
      if (panelThickness(face.panel, P, f, basis) > face.has) return face.name;
    }
    return undefined;
  };
  let lo = 0, hi = sigma;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    if (firstToFail(mid) !== undefined) hi = mid; else lo = mid;
  }
  // ...and the SHEAR criterion, at the supports. A panel gives way by
  // whichever comes first, so the building's capacity is the smaller of the
  // two over all its faces. This is what lets a wall thicker than a quarter
  // of its span have an answer at all: past that ratio the flexural number is
  // outside the thin-plate formulas' range, and shear - which grows only
  // linearly with thickness - has already overtaken it and is the one
  // reported. Nothing switches at a boundary; the minimum just changes hands.
  let shearest = Infinity;
  let shearFace = '';
  for (const face of rectangleFaces(spec, 1, walls.wall, walls.roof)) {
    const p = panelShearPressure(face.panel, face.has, f, basis);
    if (p < shearest) { shearest = p; shearFace = face.name; }
  }
  // Name the face just above the crossing, where exactly one has given way
  const flexuralFace = firstToFail(hi) ?? 'wall';
  return shearest < lo
    ? { pressure: shearest, face: shearFace, mode: 'shear' }
    : { pressure: lo, face: flexuralFace, mode: 'flexure' };
}

/**
 * The load (Pa) at which a floor slab between two rooms gives way, from either
 * side: a flat panel built into the walls around it, by bending or by shear at
 * its edge, whichever comes first.
 *
 * A round building's slab is a flat disc. It is not the building's dome, which
 * carries pressure as a membrane and is far stronger for its thickness. For a
 * disc of radius R with a fixed edge under uniform load q (Roark):
 *   bending   the largest moment is at the edge, M = q R^2 / 8
 *   shear     the whole load over the whole edge, V = q pi R^2 / (2 pi R) = q R / 2
 * The shell around it takes the pressure on itself as hoop tension, so unlike
 * a rectangle's walls it does not pull on the slab.
 *
 * `spec.height` is the height of the room below.
 */
export function floorSlabStrength(
  spec: BuildingSpec, walls: BuildingWalls, thickness: number, strengthFactor: number
): { pressure: number; mode: 'flexure' | 'shear' | 'membrane' } {
  if (spec.shape === 'rectangle') {
    // The slab's thickness has to go through faceThickness.roof, not only
    // through walls.roof: a declared face thickness WINS over the fallback, so
    // a building that names its roof would otherwise have every one of its
    // slabs judged as that roof. (It did - all three Xe-100 slabs read
    // 0.914 m, the cavity ceiling's figure.)
    return buildingBurstFace(
      {
        ...spec,
        faceThickness: { ...spec.faceThickness, roof: thickness },
        internalFaces: ['north', 'south', 'east', 'west'],
      },
      { ...walls, roof: thickness },
      strengthFactor);
  }
  const f = checkSteel(spec);
  const u = steelBasis(spec, true);
  const basis = { ...u, S: u.S * strengthFactor };
  const R = (spec.diameter ?? 40) / 2;
  const flexure = 8 * bendingSection(f, basis).k * basis.S * thickness ** 2 / R ** 2;
  const shear = 2 * shearPerUnitWidth(thickness, f, basis) / R;
  return shear < flexure ? { pressure: shear, mode: 'shear' } : { pressure: flexure, mode: 'flexure' };
}

/**
 * The wall a component has (inner diameter and thickness, m), or null when
 * it is not described as a cylinder at all (turbine casings, condensers...).
 *
 * Explicit walls are honoured - a preset's or a player's own thickness is the
 * wall that exists. Everything else is the wall its rating sizes, by the code
 * its NQA-1 box names (wall-sizing.ts). This one function feeds the wall
 * thermal node, the burst and collapse pressures and the HX tube bore, so
 * the metal that heats is the metal that bursts.
 *
 * Tanks built in the construction UI used to store a 0.05 m placeholder
 * whatever their rating; new ones store no thickness and are sized here.
 * (Saves made before that keep the 0.05 m they were saved with.)
 */
export function componentWall(
  component: { type: string; id?: string; label?: string },
  ratingBar: number
): { innerDiameter: number; thickness: number; length?: number } | null {
  const comp = component as any;
  const sized = (diameter: number, form: WallForm) => designWallThickness({
    pressureBar: ratingBar, diameter, measuredOn: 'inner', form,
    material: comp.material, nqa1: comp.nqa1, label: component.label || component.id,
  });
  switch (component.type) {
    case 'pipe':
      if (!comp.diameter) return null;
      return { innerDiameter: comp.diameter, thickness: comp.thickness ?? sized(comp.diameter, 'seamless'), length: comp.length };
    case 'vessel':
    case 'reactorVessel':
      if (!comp.innerDiameter) return null;
      return { innerDiameter: comp.innerDiameter, thickness: comp.wallThickness ?? sized(comp.innerDiameter, 'welded'), length: comp.height };
    case 'tank': {
      const D = comp.innerDiameter ?? comp.width;
      if (!D) return null;
      return { innerDiameter: D, thickness: comp.wallThickness ?? sized(D, 'welded'), length: comp.height };
    }
    case 'separator':
      // One barrel; they are all alike
      return { innerDiameter: comp.barrelDiameter, thickness: sized(comp.barrelDiameter, 'seamless'), length: comp.height };
    case 'jetPump':
      return { innerDiameter: comp.outletDiameter, thickness: sized(comp.outletDiameter, 'welded'), length: comp.height };
    case 'valve':
    case 'pump':
      // Cast (or forged) bodies: no welded seam to derate
      if (!comp.diameter) return null;
      // Body ~ a cylinder two bores long (the wall node's area uses the same)
      return { innerDiameter: comp.diameter, thickness: sized(comp.diameter, 'seamless'), length: 2 * comp.diameter };
    case 'coreBarrel':
      // Thin shell inside the vessel; its geometry sets both the Barlow
      // burst differential and the buckling collapse differential
      if (!comp.innerDiameter) return null;
      return { innerDiameter: comp.innerDiameter, thickness: comp.thickness ?? comp.barrelThickness ?? 0.05, length: comp.height };
    default:
      return null;
  }
}

/** A heat exchanger's shell wall, sized from its shell-side rating. The
 *  shell is drawn as a cylinder of its smaller dimension. */
export function hxShellWall(hx: any): { innerDiameter: number; thickness: number; length: number } {
  const D = Math.min(hx.width || 1, hx.height || 1);
  return {
    innerDiameter: D,
    length: Math.max(hx.width || 1, hx.height || 1),
    thickness: designWallThickness({
      pressureBar: hx.shellPressureRating ?? hx.pressureRating ?? 20, diameter: D,
      measuredOn: 'inner', form: 'welded', material: hx.material, nqa1: hx.nqa1,
      label: `${hx.label || hx.id} shell`,
    }),
  };
}

/** A heat exchanger's tube wall (m): seamless tubing specified by its OD. */
export function hxTubeWall(hx: any, tubeOD: number): number {
  return designWallThickness({
    pressureBar: hx.tubePressureRating || hx.pressureRating || 100, diameter: tubeOD,
    measuredOn: 'outer', form: 'seamless', material: hx.material, nqa1: hx.nqa1,
    label: `${hx.label || hx.id} tubes`,
  });
}

/**
 * A coaxial cross-vessel's two walls (m): the outer shell sized on its
 * outside diameter (the dimension the component is specified by), the inner
 * pipe on its bore. Both for the full rating - the inner pipe normally sees
 * only the inner-to-annulus differential, but it is what holds the boundary
 * if the annulus is lost.
 */
export function crossVesselWalls(
  ratingBar: number, outerDiameter: number, innerDiameter: number, nqa1: boolean, material?: string
): { outerWallThickness: number; innerWallThickness: number } {
  return {
    outerWallThickness: designWallThickness({
      pressureBar: ratingBar, diameter: outerDiameter, measuredOn: 'outer',
      form: 'welded', nqa1, material, label: 'cross-vessel shell',
    }),
    innerWallThickness: designWallThickness({
      pressureBar: ratingBar, diameter: innerDiameter, measuredOn: 'inner',
      form: 'seamless', nqa1, material, label: 'cross-vessel inner pipe',
    }),
  };
}

/**
 * A cross-vessel's internal hot-duct insulation: the gas bore it leaves
 * (m) and its conductive resistance (m2K/W) referred to the gas-side surface
 * at that bore - the exact cylindrical-shell value, r_g ln(r_pipe/r_g) / k,
 * so that Q = A_gas (T_gas - T_pipe) / (1/h + R). A bare pipe returns its
 * own bore and R = 0.
 */
export function crossVesselInsulation(cv: {
  id?: string; innerDiameter: number;
  innerInsulationThickness?: number; innerInsulationConductivity?: number;
}): { gasBore: number; resistance: number } {
  const t = cv.innerInsulationThickness ?? 0;
  if (!(t > 0)) return { gasBore: cv.innerDiameter, resistance: 0 };
  const k = cv.innerInsulationConductivity;
  if (!(k! > 0)) {
    throw new Error(`[wall-sizing] cross-vessel '${cv.id ?? '?'}' has ${t} m of hot-duct insulation ` +
      `but no innerInsulationConductivity - the insulation's resistance cannot be computed`);
  }
  const rPipe = cv.innerDiameter / 2;
  const rGas = rPipe - t;
  if (!(rGas > 0)) {
    throw new Error(`[wall-sizing] cross-vessel '${cv.id ?? '?'}': ${t} m of insulation fills the ` +
      `${cv.innerDiameter} m inner pipe - no gas bore is left`);
  }
  return { gasBore: 2 * rGas, resistance: (rGas * Math.log(rPipe / rGas)) / k! };
}
