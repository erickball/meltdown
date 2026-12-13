/**
 * Where an OTSG bundle's area goes, and why its sections end up the length
 * they do.
 *
 * The question this answers: a once-through boiler heated by ONE gas stream
 * cannot have a better overall coefficient in its superheater than in its
 * evaporator, because the two share a gas-side film and the superheater's
 * tube-side film is the worse of the two. So with the three duties close to
 * equal thirds (feedwater to saturation, latent, saturation to superheat),
 * the superheat section has to be the LONGEST, not the shortest. When the
 * model settles somewhere else, the resistance decomposition says which film
 * is responsible.
 *
 * Per section, every PRINT_EVERY seconds: duty, area, the flux that implies,
 * the wall-to-fluid difference the duty is crossing, and hence the tube-side
 * coefficient the model is actually using; beside it the gas film on the same
 * metal, so the two halves of the series resistance are side by side.
 *
 * `Q` AND `sumQ` ARE THE DUTY PASS'S OWN NUMBERS, NOT DELIVERED HEAT. Q2 in
 * particular is a CANDIDATE: otsgRate hands it to the pinned/free arm
 * relaxation as q0 and subtracts a `notRelaxed` share before anything reaches
 * the wall nodes, so the boiling row runs well above what the steam side can
 * carry and sumQ with it - a settled bundle passing 103 MW of enthalpy rise
 * reports sumQ near 119 MW. That is this diagnostic showing the closure's
 * input, not an energy imbalance in the plant. To check the balance, difference
 * the steam enthalpy against the feed and compare with reactor power; do not
 * read it off sumQ. The economizer and superheat rows are much closer to their
 * delivered values, but are still pre-relaxation.
 *
 * READ `dT` AND `hTube` WITH CARE on a section whose wall ramps. `Tw` is the
 * area-weighted mean of the metal zones the section lies under; `Tf` is the
 * section's own mean temperature, which comes off its mean ENERGY. Those are
 * two different weightings of two different ramps, and in the economizer -
 * where the wall stands only a few kelvin above the water along its whole
 * length - their difference is smaller than the discrepancy between the
 * weightings. It can come out negative while the duty is firmly positive,
 * which is an artefact of this diagnostic and not a sign error in the model.
 * The superheat and boiling rows do not have this problem, the first because
 * its film drop is tens of kelvin and the second because its water is
 * isothermal.
 *
 * Usage: npx tsx scripts/probe-otsg-section-balance.ts <preset.json> <seconds> [printEvery]
 * Env:   TUBE=hx-1-tube
 */
import { buildSimFromFile } from './lib/sim-harness';
import {
  evaluateOtsgSections,
  otsgWaterSideDuties,
  otsgZoneTemps,
  otsgSteamFilmConductance,
  otsgLiquidFilmConductance,
  otsgBoilingFilm,
  otsgGasFilmCoefficient,
  otsgGasInletTemp,
} from '../src/simulation/operators/otsg-operator';

const [presetPath, secArg, everyArg] = process.argv.slice(2);
const seconds = parseFloat(secArg ?? '3000');
const every = parseFloat(everyArg ?? '300');
const TUBE = process.env.TUBE ?? 'hx-1-tube';
const sim = buildSimFromFile(presetPath);

const C = (K: number) => (K - 273.15).toFixed(1);
const MW = (W: number) => (W / 1e6).toFixed(2);

/** The shell this tube bundle exchanges with - the one node carrying the
 *  bundle geometry that the tube's own heat exchanger built. */
function shellOf(): string {
  for (const [id, n] of sim.state.flowNodes) {
    if (n.shellBundle) return id;
  }
  throw new Error('[probe] no shell node carries bundle geometry');
}
const SHELL = shellOf();

let next = 0;
const end = sim.state.time + seconds;
while (sim.state.time < end) {
  sim.state = sim.solver.advance(sim.state, 0.05).state;
  sim.state.pendingEvents = [];
  if (sim.state.time < next) continue;
  next += every;

  const s = sim.state;
  const node = s.flowNodes.get(TUBE)!;
  const shell = s.flowNodes.get(SHELL)!;
  const { ev, flows } = evaluateOtsgSections(s, TUBE, node);
  const zoneTemps = otsgZoneTemps(s, node);
  const heatArea = node.otsg!.heatArea;

  const W = Math.max(0, flows.WSteamOut);
  const hA3 = otsgSteamFilmConductance(node, ev, W);
  const hA1 = otsgLiquidFilmConductance(node, ev, W);
  const duties = otsgWaterSideDuties(
    ev, flows, zoneTemps, heatArea, hA3, hA1,
    otsgBoilingFilm(node, ev, flows));

  // Area-weighted mean metal temperature under each section, so the
  // wall-to-fluid difference is the one the duty actually crossed.
  const fracs = [0, 1, 2].map(i => ev.sections[i].lengthFrac);
  const nZ = zoneTemps.length;
  const TMetalMean = (() => {
    // Each zone covers 1/nZ of the length; sections are stacked feed-end
    // first, so walk the axis and accumulate by overlap.
    const acc = [0, 0, 0], wgt = [0, 0, 0];
    const edges = [0, fracs[0], fracs[0] + fracs[1], 1];
    for (let k = 0; k < nZ; k++) {
      const zLo = k / nZ, zHi = (k + 1) / nZ;
      for (let i = 0; i < 3; i++) {
        const o = Math.max(0, Math.min(zHi, edges[i + 1]) - Math.max(zLo, edges[i]));
        if (o > 0) { acc[i] += o * zoneTemps[k]; wgt[i] += o; }
      }
    }
    return acc.map((a, i) => (wgt[i] > 0 ? a / wgt[i] : NaN));
  })();

  const Q = [duties.Q1, duties.Q2, duties.Q3];
  const TFluid = [ev.sections[0].T, ev.sat.T, ev.sections[2].T];
  const names = ['econ', 'evap', 'super'];

  const gasIn = otsgGasInletTemp(s, shell);
  const rows = [0, 1, 2].map(i => {
    const A = ev.sections[i].area;
    const flux = A > 0 ? Q[i] / A : NaN;
    const dT = TMetalMean[i] - TFluid[i];
    const hTube = Math.abs(dT) > 1e-6 ? flux / dT : NaN;
    const hGas = otsgGasFilmCoefficient(shell, s, TMetalMean[i]);
    return `${names[i]}: L=${fracs[i].toFixed(3)} A=${A.toFixed(0)}m2 Q=${MW(Q[i])}MW ` +
      `q"=${(flux / 1e3).toFixed(1)}kW/m2 Tw=${C(TMetalMean[i])} Tf=${C(TFluid[i])} ` +
      `dT=${dT.toFixed(1)} hTube=${(hTube / 1e3).toFixed(2)}k hGas=${(hGas / 1e3).toFixed(2)}k`;
  });

  console.log(`\nt=${s.time.toFixed(0)} P=${(shell.fluid.pressure / 1e5).toFixed(1)}bar ` +
    `gasIn=${C(gasIn)} gasBulk=${C(shell.fluid.temperature)} ` +
    `W=${W.toFixed(2)}kg/s TSteamOut=${C(ev.TSteamOut)} m=${node.fluid.mass.toFixed(0)}kg ` +
    `sumQ=${MW(Q[0] + Q[1] + Q[2])}MW`);
  for (const r of rows) console.log(`   ${r}`);
}
