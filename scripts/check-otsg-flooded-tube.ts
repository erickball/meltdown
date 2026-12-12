/**
 * A once-through tube that has FLOODED must still have a partition.
 *
 *   npx tsx scripts/check-otsg-flooded-tube.ts
 *
 * Break the primary and leave the secondary running: the steam generator loses
 * its heat source while the feed pump keeps pushing water in, so the tube fills
 * until it is nearly solid water and nothing boils. That is a physically
 * reasonable state, it is on the trajectory of any primary break that does not
 * isolate the generator, and the partition has to represent it.
 *
 * WHY THIS EXISTS. A chute-break run earlier threw from exactly this state:
 *
 *   [OTSG] the partition needs more than 220 bar to pack, though the inventory
 *   would fit as saturated liquid (4.81 m3 of 4.89 m3): 4530.1 kg carrying
 *   568 kJ/kg in 4.89 m3 (927 kg/m3) with an economizer claim of 4530 kg,
 *   bulk EOS reading two-phase at 3.1 bar.
 *
 * It does not throw any more - not from a 600 s flooding transient (watched
 * from 1479 kg to 4627 kg, 947 kg/m3, surviving), and not from the state above
 * reconstructed directly across wall temperatures and ledger claims. Which of
 * this codebase's changes stopped it is not established, so this test does not
 * claim it is FIXED; it pins the good behaviour so it cannot come back
 * unnoticed, and names the mechanism for whoever touches the closure.
 *
 * THE MECHANISM IT GUARDS is a discontinuity at the dome boundary:
 *
 *  - Bulk EOS reads 'liquid' -> evaluateOtsgPartition short-circuits to a
 *    single-fluid answer (the 'flooded' branch).
 *  - Reads 'two-phase', even at a quality of 1e-5 -> the full packing walk
 *    runs. With the ledger claiming nearly everything, the leftover boiling
 *    and superheat mass is a fraction of a kilogram that still has to fill the
 *    slack volume. Raising pressure shrinks that steam, but also lifts u_f
 *    above the slug's energy, which subcools the liquid, shrinks IT, and opens
 *    more slack. The two can chase each other to the critical point.
 *
 * At 927 kg/m3 and 568 kJ/kg the state sits within a few kg/m3 of saturated
 * liquid, so which side of the dome the property lookup returns is close to a
 * coin flip - which is why a transient crossing it may or may not land on the
 * fatal side, and why this constructs the state instead of running to it.
 *
 * A FIX, if this ever regresses, must not be a quality threshold routing small
 * x to the 'flooded' branch: that moves the cliff rather than removing it. The
 * partition needs to admit zero-length boiling and superheat sections with the
 * economizer at saturation and stay continuous as their mass goes to zero.
 * Note also that the ledger is capped at the node's total MASS (reconcileSlug)
 * with nothing bounding it by ENERGY, so it may claim mass whose energy leaves
 * no room for the remainder - and that claim is the one that cannot be packed.
 */

import { evaluateOtsgPartition } from '../src/simulation/otsg';
import { saturationPressure, saturatedLiquidEnergy }
  from '../src/simulation/water-properties';

let failures = 0;
function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}   ${msg}`);
  if (!ok) failures++;
}

// The state the chute-break run reached, to the kilogram.
const MASS = 4530.1;
const U_SPECIFIC = 568e3;
const V_TUBE = 4.89;
const geom = { tubeVolume: V_TUBE, tubeLength: 14, heatArea: 1200 };

// Saturation for this energy is where a flooded tube's pressure belongs. The
// failure mode to guard against is the walk pinning near the critical point
// instead, so the bar for "sensible" is generous - it only has to be nowhere
// near 220.
const T_SAT = (() => {
  let lo = 300, hi = 640;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    if (saturatedLiquidEnergy(mid) < U_SPECIFIC) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
})();
const P_SAT = saturationPressure(T_SAT);
console.log(`\n  tube ${V_TUBE} m3 holding ${MASS} kg at ${(U_SPECIFIC / 1e3).toFixed(0)} kJ/kg ` +
  `(${(MASS / V_TUBE).toFixed(0)} kg/m3)`);
console.log(`  saturated liquid at that energy: ${T_SAT.toFixed(1)} K, ` +
  `${(P_SAT / 1e5).toFixed(1)} bar\n`);

console.log('  wall (K)   claim   outcome');
console.log('  ' + '-'.repeat(68));

// A flooded tube's metal is still hot from before the heat source went away,
// and a hot wall is what asks the superheat section for volume its vanishing
// mass cannot supply at low pressure - so the wall is swept too.
let worstP = 0;
for (const Twall of [408, 500, 570, 650, 800]) {
  for (const f of [0.5, 0.9, 0.99, 1.0]) {
    const m1 = MASS * f;
    const slug = { m1, U1: m1 * U_SPECIFIC, uFRef: U_SPECIFIC };
    // hA1Full is not optional: section 1's shape comes from a march across that
    // film, so a pin without one would profile differently than the physics does.
    const pin = { zoneTemps: [Twall], hA1Full: 1e4, hA3Full: 1e4, WSteam: 0 };
    let detail: string;
    let ok = false;
    try {
      const r = evaluateOtsgPartition(MASS, MASS * U_SPECIFIC, slug, geom, pin);
      ok = Number.isFinite(r.P) && r.P > 0;
      worstP = Math.max(worstP, r.P);
      detail = `packs at ${(r.P / 1e5).toFixed(1)} bar`;
    } catch (e) {
      detail = 'THREW: ' + (e instanceof Error ? e.message : String(e))
        .replace(/\s+/g, ' ').slice(0, 110);
    }
    if (f === 1.0 || !ok) {
      console.log(`  ${Twall.toString().padStart(8)}   ${(100 * f).toFixed(0).padStart(4)}%   ${detail}`);
    }
    check(ok, `wall ${Twall} K, ledger claiming ${(100 * f).toFixed(0)}% - ${detail}`);
  }
}

// The pressure must be near saturation for the tube's energy, not pinned up
// near the critical point. That distinction IS the defect: the old failure was
// the walk running out of sub-critical pressure.
console.log('');
check(worstP < 10 * P_SAT,
  `the packing pressure stays near saturation across every case ` +
  `(worst ${(worstP / 1e5).toFixed(1)} bar against ${(P_SAT / 1e5).toFixed(1)} bar saturation), ` +
  `rather than being driven towards the critical point`);

if (failures > 0) {
  throw new Error(
    `[check-otsg-flooded-tube] ${failures} check(s) failed. A flooded once-through ` +
    `tube has stopped having a partition - read the notes at the top of this file ` +
    `for the mechanism and for what a fix must and must not do.`);
}
console.log('\nAll flooded-tube checks passed\n');
