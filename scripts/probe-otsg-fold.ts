/**
 * Does one boiler-tube inventory pack at more than one pressure?
 *
 * Builds tubes at a known pressure, then scans the volume the partition needs
 * against pressure, two ways:
 *   closed - boiling section developed at every pressure tried, the rest of
 *            the energy put into steam (the rule until 2026-12-28)
 *   held   - the steam that stands there held, the boiling section's mean
 *            quality from its energy (the running closure)
 * Usage: npx tsx scripts/probe-otsg-fold.ts
 */
import { otsgPartitionAtP, saturationAtP, boilingMeanVolume, subcooledLiquidV, superheatedV } from '../src/simulation/otsg';

interface Tally { n: number; uphill: number; multi: number; outOfDome: number; worst: string[] }
const tally = (): Tally => ({ n: 0, uphill: 0, multi: 0, outOfDome: 0, worst: [] });
const T: Record<string, Tally> = { closed: tally(), held: tally() };
const V = 1;
for (const P0 of [40e5, 80e5, 120e5, 150e5, 165e5, 180e5])
for (const f1 of [0.1, 0.3, 0.5, 0.7])            // economizer's share of the volume
for (const f2 of [0.05, 0.15, 0.25])              // boiling's share
for (const sub of [50e3, 150e3, 400e3])           // mean subcooling, J/kg
for (const du3 of [100e3, 200e3, 400e3, 600e3]) {
  const s = saturationAtP(P0);
  const u1 = s.u_f - sub, m1 = f1 * V / subcooledLiquidV(u1, P0);
  const v2 = boilingMeanVolume(s.v_f, s.v_g), x2 = (v2 - s.v_f) / (s.v_g - s.v_f);
  const m2 = f2 * V / v2;
  const m3 = (1 - f1 - f2) * V / superheatedV(s.u_g + du3, P0);
  const massTotal = m1 + m2 + m3;
  const UTotal = m1 * u1 + m2 * (s.u_f + x2 * (s.u_g - s.u_f)) + m3 * (s.u_g + du3);
  const at = (P: number, held: boolean) => otsgPartitionAtP(P, { massTotal, UTotal, du3, vRatio1: 1,
    slug: { m1, U1: m1 * u1, uFRef: s.u_f, ...(held ? { steamExcess: 0, PRef: P0 } : {}) } });
  const curve = (mode: string) => {
    const pts: { P: number; R: number }[] = []; let out = false;
    for (let r = 0.75; r <= 1.2501; r += 0.0125) {
      const P = P0 * r;
      if (P > 212e5) break;
      const a = at(P, mode === 'held');
      if (a.m3 > 0 && (a.x2Bar < 1e-9 || a.x2Bar > 1 - 1e-9)) out = true;
      pts.push({ P, R: a.Vsum });
    }
    return { pts, out };
  };
  for (const mode of ['closed', 'held']) {
    const t = T[mode], { pts, out } = curve(mode);
    t.n++; if (out) t.outOfDome++;
    let up = false, roots = 0;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].R > pts[i - 1].R + 1e-7) up = true;
      if ((pts[i].R - V - 1e-9) * (pts[i - 1].R - V - 1e-9) < 0) roots++;
    }
    if (up) t.uphill++;
    if (roots > 1) t.multi++;
    if (up && t.worst.length < 6) t.worst.push(`${P0 / 1e5}bar f1=${f1} f2=${f2} sub=${sub / 1e3} du3=${du3 / 1e3}`);
  }
}
for (const [k, t] of Object.entries(T)) process.stdout.write(`${k}: ${t.n} tubes, volume rises with pressure somewhere in ${t.uphill}, more than one pressure in ${t.multi}, boiling mix reached all water or all steam in ${t.outOfDome}\n   ${t.worst.join(' | ')}\n`);
