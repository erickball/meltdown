/**
 * Verifies src/simulation/steam-transport.ts against the published
 * computer-program verification points in the IAPWS releases themselves:
 *
 *   IAPWS R12-08 Table 4 (viscosity, mu_2 = 1)
 *   IAPWS R15-11 Table 4 (thermal conductivity, lambda_2 = 0)
 *
 * Both PDFs are in C:\Users\eball\Source\references. These are the release
 * authors' own numbers for exactly this purpose, so the tolerance is tight -
 * agreement to a few parts per million, which is round-off on the tabulated
 * digits. Anything looser means a coefficient is mistyped.
 *
 * Usage: npx tsx scripts/test-steam-transport.ts
 */
import { test, assert, report } from './lib/sim-harness';
import { waterViscosity, waterThermalConductivity, tubeSideFilm } from '../src/simulation/steam-transport';

/** Relative agreement, as a fraction. */
const rel = (got: number, want: number) => Math.abs(got - want) / Math.abs(want);

test('IAPWS R12-08 Table 4: viscosity at the published verification points', () => {
  // T (K), rho (kg/m3), mu (micro-Pa s). R12-08 Table 4, with mu_2 = 1.
  const points: Array<[number, number, number]> = [
    [ 298.15,  998,  889.735100],
    [ 298.15, 1200, 1437.649467],
    [ 373.15, 1000,  307.883622],
    [ 433.15,    1,   14.538324],
    [ 433.15, 1000,  217.685358],
    [ 873.15,    1,   32.619287],
    [ 873.15,  100,   35.802262],
    [ 873.15,  600,   77.430195],
    [1173.15,    1,   44.217245],
    [1173.15,  100,   47.640433],
    [1173.15,  400,   64.154608],
  ];
  for (const [T, rho, muRef] of points) {
    const got = waterViscosity(T, rho) * 1e6;   // Pa s -> micro-Pa s
    assert(rel(got, muRef) < 1e-6,
      `mu(${T} K, ${rho} kg/m3) = ${got.toFixed(6)} uPa s against R12-08's ${muRef} ` +
      `(${(rel(got, muRef) * 1e6).toFixed(2)} ppm)`);
  }
});

test('IAPWS R15-11 Table 4: thermal conductivity at the published points', () => {
  // T (K), rho (kg/m3), lambda (mW/m-K). R15-11 Table 4, where lambda_2 = 0.
  // The rho = 0 rows of that table are omitted: this implementation requires
  // a positive density (the dilute limit is a limit, not a state a node has).
  const points: Array<[number, number, number]> = [
    [298.15,  998, 607.712868],
    [298.15, 1200, 799.038144],
  ];
  for (const [T, rho, kRef] of points) {
    const got = waterThermalConductivity(T, rho) * 1e3;  // W/m-K -> mW/m-K
    assert(rel(got, kRef) < 1e-6,
      `lambda(${T} K, ${rho} kg/m3) = ${got.toFixed(6)} mW/m-K against R15-11's ${kRef} ` +
      `(${(rel(got, kRef) * 1e6).toFixed(2)} ppm)`);
  }
});

test('R15-11 dilute limit: lambda_0 alone matches the tabulated value', () => {
  // R15-11 Table 4 gives lambda(873.15 K, rho -> 0) = 79.1034659 mW/m-K and
  // Table 5 gives lambda_0(647.35 K) = 51.5764797. lambda_1 -> 1 as rho -> 0,
  // so a very small density isolates lambda_0 and checks the L_k row on its
  // own - which is what tells a typo in L_k apart from one in L_ij.
  const tiny = 1e-9;
  for (const [T, ref] of [[873.15, 79.1034659], [647.35, 51.5764797]] as Array<[number, number]>) {
    const got = waterThermalConductivity(T, tiny) * 1e3;
    assert(rel(got, ref) < 1e-7,
      `lambda_0(${T} K) = ${got.toFixed(7)} mW/m-K against the release's ${ref}`);
  }
});

test('The near-critical region is refused rather than read low', () => {
  // R12-08 Eq. 13: mu_2 exceeds 2% of mu inside 645.91-650.77 K and
  // 245.8-405.3 kg/m3. This implementation omits mu_2, so it must say so.
  let threw = false;
  try { waterViscosity(647.35, 322); } catch (e) { threw = (e as Error).message.includes('near-critical'); }
  assert(threw, 'viscosity at the critical point should refuse, not return a low number');
  // And a boiler's own steam must NOT trip it: saturated vapour at 16.5 MPa
  // is about 107 kg/m3, below the 245.8 floor.
  const ok = waterViscosity(624, 107);
  assert(ok > 0 && Number.isFinite(ok), `saturated steam at 16.5 MPa must evaluate, got ${ok}`);
});

test('Steam transport over a high-pressure superheater: magnitudes and the bore effect', () => {
  // A representative once-through superheat span at 16.5 MPa: saturated
  // vapour at ~624 K and ~107 kg/m3 at the cold end, 838 K (565 C) and
  // ~50 kg/m3 at the outlet. cp for superheated steam there is ~2.9-5
  // kJ/kg-K; 3500 is representative and only enters through Pr^0.4.
  const cp = 3500;
  const muCold = waterViscosity(624, 107), muHot = waterViscosity(838, 50);
  const kCold = waterThermalConductivity(624, 107), kHot = waterThermalConductivity(838, 50);
  // Sanity against handbook steam: ~21 uPa s and ~0.09 W/m-K near saturation
  // at 16.5 MPa, rising to ~30 uPa s and ~0.08 W/m-K at 565 C.
  assert(muCold * 1e6 > 15 && muCold * 1e6 < 30,
    `steam viscosity near saturation is ${(muCold * 1e6).toFixed(1)} uPa s`);
  assert(muHot * 1e6 > 25 && muHot * 1e6 < 40,
    `steam viscosity at 565 C is ${(muHot * 1e6).toFixed(1)} uPa s`);
  assert(kCold > 0.05 && kCold < 0.20, `steam conductivity near saturation is ${kCold.toFixed(4)} W/m-K`);
  assert(kHot > 0.05 && kHot < 0.20, `steam conductivity at 565 C is ${kHot.toFixed(4)} W/m-K`);

  // The reason this module exists: the film responds to bore. A tube of a
  // large once-through bundle carries a few tenths of a kg/s; 0.40 is the
  // scale, and G = 0.40/A.
  const perTube = 0.40;
  const G = (bore: number) => perTube / (Math.PI * bore * bore / 4);
  const hWide = tubeSideFilm(838, 50, cp, G(0.020), 0.020);
  const hNarrow = tubeSideFilm(838, 50, cp, G(0.016), 0.016);
  assert(hWide > 500 && hWide < 20000, `film in the 20 mm bore is ${hWide.toFixed(0)} W/m2-K`);
  // Dittus-Boelter at fixed mass flow gives h ~ bore^-1.8, so 20 -> 16 mm is
  // (16/20)^-1.8 = 1.494. This is the effect the old fixed 1200 W/m2-K
  // constant could not express, and the reason a stepped tube needs it.
  const ratio = hNarrow / hWide;
  assert(Math.abs(ratio - Math.pow(0.8, -1.8)) < 0.01,
    `narrowing 20 -> 16 mm raises the film by x${ratio.toFixed(3)}, expected ` +
    `x${Math.pow(0.8, -1.8).toFixed(3)} from h ~ bore^-1.8`);
  console.log(`    superheat film: ${hWide.toFixed(0)} W/m2-K at 20 mm bore, ` +
    `${hNarrow.toFixed(0)} at 16 mm (the old constant was 1200)`);
});

report('Steam Transport Properties');
