/**
 * Wall friction in a flow passage: the Darcy friction factor as a function of
 * Reynolds number and relative roughness, and the local tangent of the
 * pressure drop it produces, in the form the momentum solvers can integrate.
 *
 * WHY THIS EXISTS. The hydraulics carried ONE resistance per connection - a
 * K factor - and every K in the plant was a hand-assigned integer. That is
 * the right shape for a FORM loss (an entrance, an exit, a bend, a valve
 * body, a nozzle row, a tube bank crossed in crossflow): those really are
 * Reynolds-independent, within a few percent, over the whole range a plant
 * runs. It is the wrong shape for WALL friction, in two separate ways.
 *
 *  1. f is derivable, and it moves. The one place in the model that did
 *     derive a tube bundle's K from geometry wrote `f = 0.02` and argued that
 *     a constant was acceptable because the velocity "swings by two orders of
 *     magnitude between the liquid end of a boiler tube and the steam end
 *     anyway". That argument cuts the other way: f = 0.02 is the smooth-pipe
 *     value at Re ~ 1e5-1e6, and at the low end of that swing it is wrong by
 *     a factor of two to three.
 *
 *  2. A purely quadratic law is qualitatively wrong as the flow goes to zero.
 *     Laminar pressure drop is LINEAR in velocity (Hagen-Poiseuille), and a
 *     v^2-only law lets resistance vanish faster than it physically can,
 *     which OVERESTIMATES natural-circulation flow - exactly the regime a
 *     passive-safety sandbox exists to explore (pump trip, loss of forced
 *     circulation, PLOFC/DLOFC). The pebble bed already knew this: it uses
 *     Ergun, which has the linear term. Main-loop piping did not.
 *
 * Both are fixed by the same move, and the elegant part is that it does not
 * change the FORM of the momentum equation at all. Keep
 *
 *     dP = f (L/D) (1/2) rho v^2
 *
 * and make f a function of Reynolds number. In the laminar limit f = 64/Re is
 * itself proportional to 1/v, so the product is linear in v automatically.
 *
 * THE CORRELATION. Churchill's single equation, because it spans laminar,
 * transitional and turbulent flow in ONE smooth expression. The project rules
 * forbid thresholds and special cases, and a hand-written
 * `if (Re < 2300) f = 64/Re else f = haaland(...)` is precisely the branch
 * Churchill's equation exists to avoid - it would also put a kink in the
 * Jacobian the RK45 solver differentiates through. Haaland or Colebrook alone
 * would not do: they are turbulent correlations, and the low-flow end is the
 * end that matters here.
 *
 *   S.W. Churchill, "Friction-factor equation spans all fluid-flow regimes",
 *   Chemical Engineering 84(24), 7 Nov 1977, pp. 91-92:
 *
 *     f  = 8 [ (8/Re)^12 + 1/(A + B)^(3/2) ]^(1/12)
 *     A  = [ 2.457 ln( 1 / ( (7/Re)^0.9 + 0.27 eps/D ) ) ]^16
 *     B  = (37530/Re)^16
 *
 *   f is the DARCY friction factor (4x the Fanning one). The equation
 *   reproduces 64/Re below Re ~ 2000 and Colebrook-White above Re ~ 4000 to
 *   within a couple of percent, and crosses the transition region smoothly
 *   rather than with the jump a real pipe shows - which is the right trade
 *   for a solver, since the jump is not reproducible anyway (it depends on
 *   inlet disturbance, and real transitional data scatter by more than the
 *   difference between the two branches).
 *
 * ROUGHNESS is the one genuinely new piece of data; see the constants below.
 */

import { PEBBLE_BED_VOID_FRACTION } from './graphite';

/**
 * Absolute wall roughness of commercial steel pipe (m).
 *
 * 0.045 mm, the standard value for new commercial steel / wrought iron -
 * L.F. Moody, "Friction factors for pipe flow", Trans. ASME 66 (1944), p.
 * 671, Fig. 2; reproduced as Crane Technical Paper No. 410, "Flow of Fluids
 * Through Valves, Fittings and Pipe", Appendix A. This is the default for a
 * connection that does not say otherwise, because plant piping is what a
 * connection usually is.
 *
 * It is a NEW number in this model, so what it buys is worth stating: at the
 * bore and Reynolds number of a main coolant line (0.7 m, Re ~ 1e7) it holds
 * f at the fully-rough value 0.0124 where a hydraulically smooth pipe would
 * read 0.0081 - 50% of the wall friction. At a boiler tube's bore it is
 * nearly irrelevant, which is why drawn tubing gets its own value.
 */
export const ROUGHNESS_COMMERCIAL_STEEL = 45e-6;

/**
 * Absolute wall roughness of drawn tubing (m) - 0.0015 mm, same sources.
 * Boiler, condenser and heat-exchanger tubes are drawn, not welded pipe, and
 * at a 20 mm bore the difference between the two values is a factor of 30 in
 * eps/D.
 */
export const ROUGHNESS_DRAWN_TUBING = 1.5e-6;

/** ln(8^12) - the laminar term of Churchill's bracket once Re^12 is factored
 *  in, kept as its logarithm because the turbulent term it is added to runs
 *  past the representable range of a double at both ends of the Re axis. */
const CHURCHILL_LNQ = 12 * Math.log(8);

/** The 2.457 * 0.9 that falls out of d(ln A)/d(ln Re). */
const CHURCHILL_DLA = 2.457 * 0.9;

/**
 * One wetted passage a connection's flow has to cross. A connection always
 * has its own bore; a heat exchanger hands the connections either side of it
 * the bundle's tubes as well, because the hydraulic model carries resistance
 * on connections and not on nodes.
 *
 * `flowArea` is the area INSIDE the passage, which need not be the
 * connection's: the friction the tubes of a bundle develop is set by the
 * velocity in the tubes. Working in mass flow rather than velocity is what
 * makes that automatic - Re = mdot*D/(A*mu) and dP = w f (L/D) mdot^2 /
 * (2 rho A^2) both read the passage's own area, with no area ratio to
 * referred-to-somewhere-else anywhere in sight.
 */
export interface FrictionPassage {
  /** m - wetted length the flow travels through this passage. */
  length: number;
  /** m - hydraulic diameter, 4 A_free / P_wetted. */
  hydraulicDiameter: number;
  /** m2 - free flow area inside the passage. */
  flowArea: number;
  /** m - absolute wall roughness. Defaults to commercial steel pipe. */
  roughness?: number;
  /** Dimensionless share of the passage this connection is charged for. A
   *  bundle sitting between an inlet and an outlet connection gives each of
   *  them 0.5, so the pair carries it exactly once. Defaults to 1. */
  weight?: number;
  /** Packed with pebbles of this diameter (m). The passage then resists as the
   *  bed does (KTA 3102.3, see pebbleBedLoss), on `flowArea` empty; its
   *  hydraulic diameter and roughness are not used. */
  pebbleDiameter?: number;
  /** Runs between the fuel rods of a core: what trades places through it
   *  (exchange-flow.ts) has to get past them too. */
  amongRods?: true;
  /** ...and as built: the core, this passage's share of its flow, and its length
   *  (operators/rod-collapse.ts reshapes it as the rods come down). */
  rods?: { core: string; share: number; length: number; level?: string };
  /** Velocity heads lost besides, at this passage's own speed. */
  formLoss?: number;
  /** Another way from the same place to the same place: the flow divides so that
   *  both lose the same pressure. */
  beside?: FrictionPassage;
}

/**
 * The friction law at one flow, as both its exact value and the local tangent
 * the implicit solvers need.
 *
 * WHY A TANGENT AND NOT JUST A COEFFICIENT. The pressure solver integrates
 * momentum over a step in closed form, which it can only do for a law it can
 * invert. With f constant, dP = C*mdot*|mdot| and the backward-Euler step is
 * a quadratic. With f = f(Re), C is itself a function of the flow, and the
 * naive fix - "recompute C at the start-of-step Reynolds number and keep the
 * quadratic form" - fails exactly where this change was made for: C ->
 * infinity as the flow goes to zero (f = 64/Re does that), and the closed
 * form then predicts zero flow out of rest, so a line could never start.
 *
 * So the law is published as the two-term tangent
 *
 *     dP(m) = cLin*|m| + cQuad*m^2
 *
 * fitted to match the true law's VALUE and SLOPE at the current flow. Writing
 * n = d ln(dP) / d ln|m| for the true local exponent (n = 2 for a form loss
 * or fully-rough pipe, n = 1 in the laminar limit, in between elsewhere), the
 * fit is
 *
 *     cQuad = (n - 1) dP / m^2        cLin = (2 - n) dP / |m|
 *
 * - both finite at m = 0, where cQuad vanishes and cLin becomes exactly
 * Hagen-Poiseuille's 32 mu L / (rho A D^2). Backward Euler over the two-term
 * law is still a quadratic:
 *
 *     |m*| = ( sqrt(a^2 + 4 g |b|) - a ) / (2 g),   a = 1 + G0 cLin,
 *                                                   g = G0 cQuad
 *
 * which collapses to the old closed form at a = 1. At a converged steady
 * state the tangent touches the true law in both value and slope, so the
 * settled flow is the one Churchill's f actually implies; only the transient
 * path is a linearization, which is what every term in this solve already is.
 *
 * THE SIGN OF cLin. n lies in [1, 2] everywhere except the transition region,
 * where f climbs off the laminar line onto the turbulent branch (the Moody
 * jump, smoothed) and the pressure drop genuinely rises FASTER than v^2 -
 * n reaches about 2.4 around Re = 3000. cLin is negative there. That is the
 * correlation being reported honestly rather than a defect, and clamping it
 * would invent a threshold the physics does not have, so it is left alone.
 * The closed form stays well-posed: cQuad > 0 always (n > 1 wherever there is
 * any flow at all), so g > 0, and then
 *
 *     a + 2 g |m*| = sqrt(a^2 + 4 g |b|) > 0,   d|m*|/d|b| = 1/sqrt(...) > 0
 *
 * - the conductance the solver divides by is positive and the predicted flow
 * is monotone in the driving pressure whatever a's sign is. a itself can only
 * go negative when G0*|cLin| > 1, and |cLin| is bounded above by roughly
 * twice the resting Hagen-Poiseuille coefficient, so that needs
 * dt * 64 mu / (rho D^2) > 1: a sub-millimetre bore integrated over a
 * second. The caller must pick the numerically stable root form by the sign
 * of a (see the pressure solver), which is all a < 0 costs.
 */
export interface FrictionTangent {
  /** Pa, >= 0 - the friction pressure drop MAGNITUDE at this flow, exact. */
  dP: number;
  /** Pa per (kg/s), >= 0 - linear coefficient of the local tangent. */
  cLin: number;
  /** Pa per (kg/s)^2, >= 0 - quadratic coefficient of the local tangent. */
  cQuad: number;
  /** Pa per (kg/s), >= 0 - d(dP)/d|mdot|, exact. */
  slope: number;
}

/**
 * Churchill's friction factor TIMES the Reynolds number, plus the log-slope
 * d ln(f Re) / d ln Re.
 *
 * WHY f*Re RATHER THAN f. f itself is unbounded at rest (64/Re), and so is
 * every K and quadratic coefficient built from it, while the pressure drop
 * and its slope are perfectly finite there. f*Re is the combination that
 * stays finite - it is 64 in the laminar limit - and every quantity this
 * module publishes is built from it, so nothing in the chain ever has to
 * represent an infinity or divide one by zero.
 *
 * The slope is returned alongside because the caller needs it for the
 * Jacobian and it is nearly free here: it is the same P and (A+B) the value
 * already cost. d ln f / d ln Re is this slope minus one.
 *
 * NUMERICS. A and B are sixteenth powers of quantities that run over many
 * decades, and Churchill then takes (A+B)^(-3/2) of their sum, so a direct
 * evaluation overflows at both ends of the Reynolds range (B ~ Re^-16 passes
 * 1e308 below Re ~ 1e-12; A grows without bound as the roughness term goes to
 * zero). Everything below therefore works on ln A and ln B and factors Re^12
 * inside the bracket, which keeps every intermediate in range and makes the
 * laminar limit come out as an underflow to zero rather than as 0 * Infinity.
 */
export function churchillFrictionTimesRe(
  Re: number, relRough: number
): { fRe: number; logSlope: number } {
  if (!(relRough >= 0) || !Number.isFinite(relRough)) {
    throw new Error(
      `[pipe-friction] relative roughness must be a finite non-negative number, ` +
      `got ${relRough}.`);
  }
  if (!(Re >= 0) || !Number.isFinite(Re)) {
    throw new Error(
      `[pipe-friction] Reynolds number must be a finite non-negative number, got ${Re}.`);
  }
  if (Re === 0) {
    // Removable singularity, written out rather than evaluated: f -> 64/Re,
    // so f*Re -> 64 (a constant, hence zero log-slope) and the pressure drop
    // is exactly Hagen-Poiseuille's, linear in flow. The formula below is
    // 0 * Infinity here.
    return { fRe: 64, logSlope: 0 };
  }

  const lnRe = Math.log(Re);
  // Churchill's roughness/Reynolds blend inside A:
  //     W = (7/Re)^0.9 + 0.27 eps/D
  // formed in LOG space, because u = (7/Re)^0.9 itself overflows below
  // Re ~ 1e-307 (which a denormal mass flow really does reach - a settling
  // loop produced Re = 3.9e-308), and an infinite u then poisons ln A even
  // though A is utterly negligible against B there.
  //     ln W = ln u + ln(1 + r/u),  r/u = exp(ln r - ln u)
  const lnU = 0.9 * (Math.log(7) - lnRe);
  const r = 0.27 * relRough;
  const rOverU = r > 0 ? Math.exp(Math.log(r) - lnU) : 0;
  const LA = 2.457 * -(lnU + Math.log1p(rOverU));
  const lnAbsLA = Math.log(Math.abs(LA));

  // ln A and ln B. A = LA^16 is positive whatever LA's sign (LA goes negative
  // below Re ~ 7, where B dominates A by scores of decades anyway), so the
  // log of its magnitude is all that is needed to place it.
  const lnA = 16 * lnAbsLA;
  const lnB = 16 * (Math.log(37530) - lnRe);
  const M = Math.max(lnA, lnB);
  const eA = Math.exp(lnA - M);
  const eB = Math.exp(lnB - M);
  const den = eA + eB;

  // d ln(A+B)/d ln Re = (dA/dlnRe + dB/dlnRe)/(A+B), each term scaled by
  // e^-M so neither has to be representable on its own.
  //   dA/dlnRe = 16 LA^15 * 2.457*0.9*u/W,  dB/dlnRe = -16 B
  // u/W is written as 1/(1 + r/u) so it stays in [0, 1] at both ends (it is
  // 1 for a perfectly smooth wall and at vanishing Re, 0 at vanishing u).
  const uFrac = 1 / (1 + rOverU);
  const eAOverLA = Math.sign(LA) * Math.exp(15 * lnAbsLA - M);
  const dlnApB = (16 * CHURCHILL_DLA * uFrac * eAOverLA - 16 * eB) / den;

  // P = Re^12 / (A+B)^(3/2), the turbulent term with Re^12 factored in. It
  // too stays in logs: ln P passes 709 (where the exponential overflows)
  // around Re = 1e27, and the laminar term Q = 8^12 it is being added to is
  // then utterly negligible - so the sum is taken by factoring the larger of
  // the two out, and the fraction P/(Q+P) the slope needs comes from the same
  // comparison. The whole expression therefore has no representable upper or
  // lower limit on Re at all.
  const lnP = 12 * lnRe - 1.5 * (M + Math.log(den));
  const M2 = Math.max(CHURCHILL_LNQ, lnP);
  const lnQP = M2 + Math.log1p(Math.exp(Math.min(CHURCHILL_LNQ, lnP) - M2));
  const fRe = 8 * Math.exp(lnQP / 12);
  // d ln(fRe)/d ln Re = (1/12) (dP/dlnRe)/(Q+P), dP/dlnRe = P(12 - 1.5 dln(A+B))
  const fracP = 1 / (1 + Math.exp(CHURCHILL_LNQ - lnP));
  const logSlope = (fracP * (12 - 1.5 * dlnApB)) / 12;

  if (!Number.isFinite(fRe) || !Number.isFinite(logSlope) || !(fRe > 0)) {
    throw new Error(
      `[pipe-friction] Churchill's equation came out non-finite at Re=${Re}, ` +
      `eps/D=${relRough}: f*Re=${fRe}, dln(fRe)/dlnRe=${logSlope} ` +
      `(lnA=${lnA}, lnB=${lnB}, lnP=${lnP}).`);
  }
  return { fRe, logSlope };
}

/**
 * The Darcy friction factor itself, for anything that wants to look at the
 * correlation rather than use it (tests, the Moody-chart check script, a
 * tooltip). Infinite at Re = 0, which is why the solvers use f*Re instead.
 */
export function churchillFrictionFactor(Re: number, relRough: number): number {
  if (Re === 0) return Infinity;
  return churchillFrictionTimesRe(Re, relRough).fRe / Re;
}

/**
 * How much more heat a rough wall takes from a flow along it than a smooth one:
 * Norris (1970), Nu/Nu_smooth = (f/f_smooth)^(0.68 Pr^0.215). Less than the
 * friction goes up by, since heat has to cross the still gas between the
 * bumps and drag does not. 1 where the flow is laminar and the bumps are buried.
 * Fitted for up to four times the smooth friction; beyond that real walls gain
 * little more, and this says too much.
 */
export function roughWallFactor(Re: number, relRough: number, Pr: number): number {
  const smooth = churchillFrictionTimesRe(Re, 0).fRe;
  return Math.pow(churchillFrictionTimesRe(Re, relRough).fRe / smooth, 0.68 * Math.pow(Pr, 0.215));
}

/**
 * Pressure loss through a poured bed of pebbles, KTA 3102.3 (Re/(1-e) from 1 to
 * 1e5):
 *   dP/L = psi (1-e)/e³ G²/(2 rho d),  psi = 320/Re' + 6/Re'^0.1,  Re' = G d/((1-e) mu)
 * with G the mass flux the bed's cross-section would have empty. Written like the
 * pipe's friction times Re, so that it stays finite at rest: dP = coefficient * G
 * * L/(2 rho). `logSlope` is d ln(coefficient)/d ln G, 0 at rest and 0.9 in fast
 * flow.
 */
export function pebbleBedLoss(
  massFlux: number, mu: number, pebbleDiameter: number,
): { coefficient: number; logSlope: number } {
  const e = PEBBLE_BED_VOID_FRACTION, d = pebbleDiameter;
  const fast = 6 * Math.pow(massFlux * d / ((1 - e) * mu), 0.9);
  return {
    coefficient: (320 + fast) * (1 - e) ** 2 * mu / (e ** 3 * d * d),
    logSlope: 0.9 * fast / (320 + fast),
  };
}

/**
 * How a flow divides between a passage and the one beside it: the part of it
 * that goes `beside`, the pressure both lose (Pa), and how that changes with
 * the whole flow (Pa per kg/s).
 */
export function divideFlow(both: FrictionPassage, mdot: number, rho: number, mu: number): { beside: number; dP: number; slope: number } {
  const one = [{ ...both, beside: undefined, weight: 1 }], other = [both.beside!], m = Math.abs(mdot);
  const parallel = (a: number, b: number): number => a * b / (a + b);
  // Laminar, it divides as the two resistances
  const a0 = passageFriction(one, 0, rho, mu).slope, b0 = passageFriction(other, 0, rho, mu).slope;
  if (m === 0) return { beside: a0 / (a0 + b0), dP: 0, slope: parallel(a0, b0) };
  let lo = 0, hi = 1, x = a0 / (a0 + b0);
  for (let i = 0; i < 100; i++) {
    const a = passageFriction(one, (1 - x) * m, rho, mu), b = passageFriction(other, x * m, rho, mu);
    const off = b.dP - a.dP;
    if (Math.abs(off) <= 1e-10 * (a.dP + b.dP) || hi - lo < 1e-15) return { beside: x, dP: (a.dP + b.dP) / 2, slope: parallel(a.slope, b.slope) };
    if (off > 0) hi = x; else lo = x;
    const next = x - off / (m * (a.slope + b.slope));
    x = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  throw new Error(`[pipe-friction] found no way to divide ${m} kg/s between two passages.`);
}

/**
 * The friction of a set of passages at one mass flow, as a FrictionTangent.
 *
 * `rho` is the density the momentum equation is using for this flow (the
 * density of the phase actually moving), so the pressure drop and the
 * velocity stay consistent with each other. `mu` is that same stream's
 * dynamic viscosity.
 *
 * The sum is taken over the quantity `lin_s = c_s |m|`, where c_s is the
 * passage's quadratic coefficient: that product is finite at rest (it tends
 * to Hagen-Poiseuille's coefficient) while c_s alone is not. In terms of
 * Churchill's f*Re,
 *
 *     c_s |m| = w (f Re) L mu / (2 rho A D^2)
 *
 * with every Re-dependence carried by the one bounded factor.
 */
export function passageFriction(
  passages: readonly FrictionPassage[],
  mdot: number,
  rho: number,
  mu: number,
): FrictionTangent {
  if (!(rho > 0) || !Number.isFinite(rho)) {
    throw new Error(
      `[pipe-friction] wall friction needs a positive flow density, got ${rho} kg/m3.`);
  }
  if (!(mu > 0) || !Number.isFinite(mu)) {
    throw new Error(
      `[pipe-friction] wall friction needs a positive dynamic viscosity, got ${mu} Pa s.`);
  }
  const m = Math.abs(mdot);

  // lin  = sum_s c_s |m|          (Pa per kg/s)
  // dlin = sum_s kappa_s c_s |m|  with kappa_s = d ln f_s / d ln|m|
  let lin = 0;
  let dlin = 0;
  for (const p of passages) {
    const L = p.length;
    const D = p.hydraulicDiameter;
    const A = p.flowArea;
    const w = p.weight ?? 1;
    if (p.beside) {
      const { dP, slope } = divideFlow(p, m, rho, mu);
      const term = w * (m > 0 ? dP / m : slope);
      lin += term;
      dlin += (m > 0 ? slope * m / dP - 2 : -1) * term;
      continue;
    }
    if (!(L > 0) || !(D > 0) || !(A > 0) || !(w > 0)) {
      throw new Error(
        `[pipe-friction] a friction passage has no usable geometry: ` +
        `length=${L} m, hydraulicDiameter=${D} m, flowArea=${A} m2, weight=${w}. ` +
        `Wall friction is derived from geometry, so a passage without it cannot ` +
        `be charged for - give it a length, a bore and an area, or do not declare it.`);
    }
    if (p.formLoss) lin += w * p.formLoss * m / (2 * rho * A * A);   // (constant coefficient: nothing in dlin)
    if (p.pebbleDiameter) {
      const { coefficient, logSlope } = pebbleBedLoss(m / A, mu, p.pebbleDiameter);
      const term = w * coefficient * L / (2 * rho * A);
      lin += term;
      dlin += (logSlope - 1) * term;
      continue;
    }
    const Re = m * D / (A * mu);
    const { fRe, logSlope } = churchillFrictionTimesRe(Re, (p.roughness ?? ROUGHNESS_COMMERCIAL_STEEL) / D);
    const term = w * fRe * L * mu / (2 * rho * A * D * D);
    lin += term;
    // Re is proportional to |m| at fixed geometry and properties, so
    // d ln f / d ln|m| is d ln f / d ln Re, which is logSlope - 1.
    dlin += (logSlope - 1) * term;
  }

  if (!(lin > 0)) {
    // No passages at all: a connection that declares no wetted geometry has
    // no wall friction, and its form losses are all it has. Not an error -
    // a break orifice is exactly this - but the tangent is then identically
    // zero and the caller's form-loss K is carrying the whole resistance.
    return { dP: 0, cLin: 0, cQuad: 0, slope: 0 };
  }

  // kappa in [-1, 0]: the mass-flow log-slope of the whole friction
  // coefficient, so the true local exponent of dP in |m| is n = 2 + kappa.
  const kappa = dlin / lin;
  const dP = lin * m;
  return {
    dP,
    // cLin = (2 - n) dP/|m| = -kappa * lin, cQuad = (n - 1) dP/m^2
    cLin: -kappa * lin,
    cQuad: m > 0 ? (1 + kappa) * lin / m : 0,
    slope: (2 + kappa) * lin,
  };
}
