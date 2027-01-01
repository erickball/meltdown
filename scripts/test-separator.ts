/**
 * Swirl separators: one barrel on its own, with the flows it has to split
 * given, run to the water content at which it holds steady; and what a
 * separator component turns into in the simulation.
 *
 * What to compare with: swirl separators of BWR type carry over 2.5-20% of
 * the water and carry under 0.2-0.4% steam by weight in the water, both
 * depending on the quality coming in, with the carry-under growing above
 * 12-14% as the film on the wall gets thinner (doi 10.3390/jne6040042 and
 * the tests it reviews). One stage here carries under 0.5-1%, somewhat more
 * than those.
 *
 * Run: npx tsx scripts/test-separator.ts
 */
import { drawAtEnd, pressureAtEnd } from '../src/simulation/operators/connection-hydraulics';
import { nodeVoidProfile, planAreas, swirlAcceleration } from '../src/simulation/operators/phase-profile';
import { saturatedLiquidDensity, saturatedVaporDensity } from '../src/simulation/water-properties';
import {
  separatorOpening, separatorFlowArea, separatorVolume, separatorBarrelPositions, separatorBankWidth, type SeparatorGeometry,
} from '../src/separator-geometry';
import type { FlowConnection, FlowNode } from '../src/simulation/types';
import { buildSimFromFile } from './lib/sim-harness';

let passed = 0, failed = 0;
function test(name: string, f: () => void): void {
  try { f(); passed++; console.log(`  ok    ${name}`); }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`); }
}
function between(v: number, lo: number, hi: number, what: string): void {
  if (!(v >= lo && v <= hi)) throw new Error(`${what}: ${v}, expected ${lo} to ${hi}`);
}

const BARREL: SeparatorGeometry = {
  id: 'sep', units: 1, barrelDiameter: 0.22, height: 1.8, vaneAngle: 45, lossCoefficient: 8, skimmerFraction: 0.3,
};
const T72 = 561;

function barrelNode(s: SeparatorGeometry, T: number, water: number, speed: number): FlowNode {
  const rl = saturatedLiquidDensity(T), rv = saturatedVaporDensity(T), V = separatorVolume(s);
  const mass = V * (water * rl + (1 - water) * rv);
  return {
    id: s.id, label: s.id, volume: V, height: s.height, elevation: 0,
    flowArea: separatorFlowArea(s), hydraulicDiameter: s.barrelDiameter,
    swirl: { units: s.units, diameter: s.barrelDiameter, vaneTangent: Math.tan(s.vaneAngle * Math.PI / 180), speed },
    fluid: { temperature: T, pressure: 72e5, phase: 'two-phase', quality: V * (1 - water) * rv / mass, mass },
  } as unknown as FlowNode;
}
function line(s: SeparatorGeometry, port: 'steam' | 'drain'): FlowConnection {
  const o = separatorOpening(s, port), A = separatorFlowArea(s) * o.share;
  return {
    id: port, fromNodeId: s.id, toNodeId: 'x', flowArea: A, hydraulicDiameter: Math.sqrt(4 * A / Math.PI),
    fromElevation: o.elevation, fromOpeningHeight: o.openingHeight, fromPhaseTolerance: o.tolerance, massFlowRate: 1,
  } as unknown as FlowConnection;
}

/** `W` kg/s of quality `x` in, `drain` times its water taken by the drain. */
function split(over: Partial<SeparatorGeometry>, W: number, x: number, drain = 0.97, T = T72):
{ g: number; steamQuality: number; carryover: number; carryunder: number; water: number } {
  const s = { ...BARREL, ...over };
  const rl = saturatedLiquidDensity(T), rv = saturatedVaporDensity(T);
  const liquid = W * (1 - x), steam = W * x, Wd = drain * liquid, Ws = W - Wd;
  const speed = (liquid / rl + steam / rv) / separatorFlowArea(s);
  const H = s.height, f = s.skimmerFraction * H;
  const at = (water: number) => {
    const n = barrelNode(s, T, water, speed);
    let ld = Wd * (1 - x), ls = Ws * (1 - x);
    for (let i = 0; i < 60; i++) {
      n.phaseTraffic = { boiling: 0, ends: [
        { id: 'in', lo: 0, hi: H, liquid, steam, gas: 0 },
        { id: 'drain', lo: 0, hi: f, liquid: -ld, steam: ld - Wd, gas: 0 },
        { id: 'steam', lo: f, hi: H, liquid: -ls, steam: ls - Ws, gas: 0 }] };
      ld += 0.4 * (Wd * drawAtEnd(n, line(s, 'drain'), true, Wd).wLiquid - ld);
      ls += 0.4 * (Ws * drawAtEnd(n, line(s, 'steam'), true, Ws).wLiquid - ls);
    }
    return { ld, ls, n };
  };
  let lo = 1e-4, hi = 1 - 1e-4;
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2, r = at(m);
    if (r.ld + r.ls > liquid) hi = m; else lo = m;
  }
  const { ld, ls, n } = at((lo + hi) / 2);
  return { g: swirlAcceleration(n) / 9.81, steamQuality: 1 - ls / Ws, carryover: ls / liquid, carryunder: 1 - ld / Wd, water: hi };
}

console.log('\nSteam separators');

test('A BWR barrel (54 kg/s at 14% steam) separates as measured ones do', () => {
  const r = split({}, 54, 0.14);
  between(r.g, 30, 100, 'swirl, g');
  between(r.carryover, 0.025, 0.20, 'share of the water carried over');
  between(r.carryunder, 0.001, 0.015, 'steam in the drain by weight');
  between(r.steamQuality, 0.7, 0.95, 'quality leaving one stage');
});

test('The thinner film of a drier inlet lets more steam under', () => {
  const wet = split({}, 54, 0.08), dry = split({}, 54, 0.25);
  if (!(dry.carryunder > 1.5 * wet.carryunder)) throw new Error(`${wet.carryunder} at 8%, ${dry.carryunder} at 25%`);
});

test('Without vanes it is a pipe that hardly separates; more swirl does better, smoothly', () => {
  const dryness = [0, 10, 20, 30, 45, 60].map(vaneAngle => split({ vaneAngle }, 54, 0.14).steamQuality);
  for (let i = 1; i < dryness.length; i++) {
    if (!(dryness[i] > dryness[i - 1])) throw new Error(`quality ${dryness.join(', ')}`);
  }
  between(dryness[0], 0.14, 0.65, 'quality leaving straight vanes');
  between(dryness[4], 0.7, 1, 'quality leaving 45 degree vanes');
});

test('The spinning film presses on the wall, so the drain has more behind it than the water\'s weight', () => {
  const still = barrelNode(BARREL, T72, 0.2, 0), spun = barrelNode(BARREL, T72, 0.2, 7);
  const head = (n: FlowNode): number => pressureAtEnd(n, line(BARREL, 'drain'), true) - n.fluid.pressure;
  const rl = saturatedLiquidDensity(T72);
  // rho v_t^2 / 2 over the whole section; over the film, its share of that
  between(head(spun) - head(still), 0.05 * 0.5 * rl * 49, 0.3 * 0.5 * rl * 49, 'extra pressure at the drain, Pa');
});

test('A bank fits its barrels: none overlap, none stand outside', () => {
  for (const units of [2, 7, 12, 50, 200]) {
    const R = separatorBankWidth(units, 0.22) / 2, p = separatorBarrelPositions(units, 0.22);
    for (let i = 0; i < units; i++) {
      if (Math.hypot(p[i].x, p[i].y) + 0.11 > R + 1e-9) throw new Error(`${units}: barrel ${i} sticks out`);
      for (let j = 0; j < i; j++) {
        const d = Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y);
        if (d < 0.22) throw new Error(`${units}: barrels ${i} and ${j} are ${d} m apart`);
      }
    }
  }
});

test('A tank\'s water stands higher round what is inside it', () => {
  const n = barrelNode({ ...BARREL, barrelDiameter: 4, height: 20 }, T72, 0.3, 0);
  delete n.swirl;
  const full = Math.PI * 4, inside = 9;
  n.volume = full * 20 - inside * 13;
  n.internalObstructions = [{ bottomElevation: 0, topElevation: 13, crossSectionalArea: inside }];
  const rl = saturatedLiquidDensity(T72), rv = saturatedVaporDensity(T72);
  const water = (full - inside) * 13 + full * 1;     // up to a metre over it
  n.fluid.mass = water * rl + (n.volume - water) * rv;
  n.fluid.quality = (n.volume - water) * rv / n.fluid.mass;
  between(nodeVoidProfile(n).level, 13.9, 14.1, 'still level');
  n.phaseTraffic = { boiling: 0, ends: [
    { id: 'in', lo: 1.9, hi: 2.1, liquid: 0, steam: 10, gas: 0 }, { id: 'out', lo: 19.8, hi: 20, liquid: 0, steam: -10, gas: 0 }] };
  const p = nodeVoidProfile(n);                      // checks its own volume
  between(p.level, 14.1, 16, 'frothing level');
  const at = (z: number): number => { const i = p.z1.findIndex(t => t > z); return p.a0[i]; };
  if (!(at(5) > 1.5 * at(13.5))) throw new Error(`steam is held up less where there is more room: ${at(5)} beside, ${at(13.5)} over`);
  between(planAreas(n).area[0], full - inside - 1e-9, full - inside + 1e-9, 'area beside');
});

test('One thing standing on another in a tank: a rounding error between them is not a gap', () => {
  const n = barrelNode({ ...BARREL, barrelDiameter: 4, height: 20 }, T72, 0.3, 0);
  delete n.swirl;
  const full = Math.PI * 4, lower = 9, upper = 4, joint = 3.5 + 12.9 - 3.5;   // 12.899999999999999
  if (joint === 12.9) throw new Error('these heights were to differ by a rounding error');
  n.volume = full * 20 - lower * 12.9 - upper * 5;
  n.internalObstructions = [
    { bottomElevation: 0, topElevation: 12.9, crossSectionalArea: lower }, { bottomElevation: joint, topElevation: 17.9, crossSectionalArea: upper }];
  if (planAreas(n).area.length !== 3) throw new Error(`${planAreas(n).area.length} pieces for three areas`);
  // A mist all the way up, which has no level to take up an error in the volume
  const rl = saturatedLiquidDensity(T72), rv = saturatedVaporDensity(T72), water = 1e-4 * n.volume;
  n.fluid.mass = water * rl + (n.volume - water) * rv;
  n.fluid.quality = (n.volume - water) * rv / n.fluid.mass;
  n.phaseTraffic = { boiling: 0, ends: [
    { id: 'in', lo: 0.1, hi: 0.3, liquid: 20, steam: 100, gas: 0 }, { id: 'out', lo: 19.8, hi: 20, liquid: -20, steam: -100, gas: 0 }] };
  between(nodeVoidProfile(n).level, 0, 0.01, 'level');   // checks its own volume
});

test('The BWR preset\'s bank is built as designed', () => {
  const { state } = buildSimFromFile('src/presets/bwr.json');
  const n = state.flowNodes.get('sep-1')!;
  between(n.volume, 3.3, 3.6, '50 barrels of 0.22 by 1.8 m');
  const into = state.flowConnections.find(c => c.toNodeId === 'sep-1')!;
  between(into.toOpeningHeight!, 1.8, 1.8, 'the inlet spreads over the section');
  between(into.resistanceCoeff!, 49.9, 50.1, '42 of its own and the vanes\' 8');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
