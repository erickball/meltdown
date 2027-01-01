/**
 * How fast the phases of a two-phase node settle apart, and where that leaves
 * them when some of each is passing through (operators/phase-profile.ts).
 *
 * Bubbles rise through water at about 0.25 m/s and drops fall through air at
 * several m/s. The model has one law for both, on the density of what is round
 * the particle; when it used the liquid's density everywhere, a blowdown's
 * water hung in the containment atmosphere instead of raining out.
 *
 * Run: npx tsx scripts/test-phase-settling.ts
 */
import { WATER } from '../src/simulation/coolant';
import { test, assert, assertBetween, report } from './lib/sim-harness';
import type { FlowNode, PhaseTraffic } from '../src/simulation/types';
import {
  WAVES,
  driftScales, driftSpeed as speedAt, nodeVoidProfile, profileLayers, SmearedProfile, openingAboveLevel, type VoidProfile,
} from '../src/simulation/operators/phase-profile';
import { steamGrowth } from '../src/simulation/operators/phase-traffic';
import { nodeGasVolume, solveMixtureState } from '../src/simulation/mixture-properties';
import { saturatedLiquidDensity, saturatedVaporDensity, saturatedLiquidEnergy, saturatedVaporEnergy, saturationPressure } from '../src/simulation/water-properties';
import { emptyGasComposition, mixtureEnergy } from '../src/simulation/gas-properties';

const HEIGHT = 10, VOLUME = 1000;

/** A node at saturation: `liquid` of its volume is water, the rest steam plus any gas. */
function node(T: number, liquid: number, gas: { N2?: number } = {}): FlowNode {
  const mL = saturatedLiquidDensity(T) * VOLUME * liquid;
  const mV = saturatedVaporDensity(T) * VOLUME * (1 - liquid);
  return {
    id: 'n', label: 'n', volume: VOLUME, height: HEIGHT, elevation: 0,
    hydraulicDiameter: 1, flowArea: 1,
    fluid: {
      temperature: T, pressure: saturationPressure(T), phase: 'two-phase',
      mass: mL + mV, quality: mV / (mL + mV), internalEnergy: 0,
      ncg: { ...emptyGasComposition(), ...gas }, gasVolume: VOLUME * (1 - liquid),
    },
  } as unknown as FlowNode;
}

/** Drift speed through the node's own mixture. */
const driftSpeed = (n: FlowNode): number => speedAt(driftScales(n), nodeGasVolume(n) / n.volume);

/** Moles of nitrogen that make `bar` of partial pressure over the gas space. */
const n2 = (bar: number, T: number, liquid: number) => bar * 1e5 * VOLUME * (1 - liquid) / (8.314 * T);

test('A few bubbles in water rise at the speed of a bubble', () => {
  assertBetween(driftSpeed(node(373.15, 0.999)), 0.22, 0.27, 'bubble rise speed at 1 atm (m/s)');
});

test('A little water in a building full of air falls at the speed of rain', () => {
  const T = 312;
  assertBetween(driftSpeed(node(T, 3e-4, { N2: n2(1, T, 3e-4) })), 5, 9, 'drop fall speed in air (m/s)');
});

test('Drops fall slower through dense gas than through thin gas', () => {
  const T = 312, thin = driftSpeed(node(T, 1e-4, { N2: n2(1, T, 1e-4) }));
  const dense = driftSpeed(node(T, 1e-4, { N2: n2(40, T, 1e-4) }));
  // Terminal speed goes as one over the root of the gas's density
  assertBetween(thin / dense, 4.5, 7, 'fall speed at 1 bar over that at 40 bar');
});

test('Settling speeds up smoothly as a node empties, with no void at which it jumps', () => {
  let last = driftSpeed(node(373.15, 0.999));
  for (let i = 1; i <= 400; i++) {
    const liquid = 0.999 * Math.pow(1e-4, i / 400);
    const u = driftSpeed(node(373.15, liquid));
    assert(u > last, `drift should rise as liquid falls to ${liquid.toExponential(2)}: ${last} -> ${u} m/s`);
    assert(u / last < 1.03, `drift jumped ${last} -> ${u} m/s at liquid fraction ${liquid.toExponential(2)}`);
    last = u;
  }
});

test('Near the critical point nothing settles', () => {
  const far = driftSpeed(node(600, 0.5)), near = driftSpeed(node(646.5, 0.5));
  assert(near < 0.35 * far, `drift should vanish towards the critical point: ${far} m/s at 600 K, ${near} m/s at 646.5 K`);
});

// ---------------------------------------------------------------------------
// Where the phases stand with traffic through the node: 100 m2 by 10 m, 72 bar
const T72 = 561, RHO_L = saturatedLiquidDensity(T72), RHO_V = saturatedVaporDensity(T72);

/** Traffic: [height, water m3/s, steam m3/s], positive into the node. */
function traffic(boiling: number, ...ends: Array<[number, number, number]>): PhaseTraffic {
  return {
    boiling: boiling * RHO_V,
    ends: ends.map(([z, l, v], i) => ({
      id: String(i), lo: Math.max(0, z - 0.1), hi: Math.min(HEIGHT, z + 0.1), liquid: l * RHO_L, steam: v * RHO_V, gas: 0,
    })),
  };
}
function profile(liquid: number, t: PhaseTraffic): VoidProfile {
  const n = node(T72, liquid);
  n.phaseTraffic = t;
  return nodeVoidProfile(n);
}
const reader = new SmearedProfile();
const voidAt = (p: VoidProfile, z: number): number => reader.set(p, 0).at(z);

test('Steam let in half-way up froths the water above it and not below', () => {
  const p = profile(0.7, traffic(0, [5, 10, 20], [0.2, -10, 0], [10, 0, -20]));
  assert(voidAt(p, 4.8) === 0 && voidAt(p, 1) === 0, `clear water below the inlet: ${voidAt(p, 1)}, ${voidAt(p, 4.8)}`);
  assertBetween(voidAt(p, 6), 0.4, 0.6, 'void of the froth, 0.2 m/s of steam through water');
  assertBetween(p.level, 8, 9.9, 'the froth stands higher than the 7 m of water alone');
  assert(voidAt(p, 9.95) === 1, 'dry steam over it');
});

test('A feedwater ring just above the level wets only the steam between them', () => {
  const near = profile(0.7, traffic(0, [7.3, 10, 0], [0.2, -10, 0]));
  const far = profile(0.7, traffic(0, [9.8, 10, 0], [0.2, -10, 0]));
  assert(voidAt(near, 6.9) === 0 && voidAt(near, 7.5) === 1, 'no water above the ring, no steam below the level');
  const airborne = (p: VoidProfile) => 7 - p.level;
  assertBetween(airborne(near) / airborne(far), 0.05, 0.15, 'water in the air goes as the height it falls');
  assert(voidAt(profile(0.7, traffic(0, [3, 10, 0], [0.2, -10, 0])), 7.5) === 1, 'under water it wets nothing');
});

test('Flow leaving mixes nothing by itself', () => {
  const p = profile(0.7, traffic(0, [0.2, -50, 0], [10, 0, -50]));
  assert(Math.abs(p.level - 7) < 1e-9 && voidAt(p, 6.9) === 0 && voidAt(p, 7.1) === 1, 'a sharp surface at the still level');
});

test('Water going down faster than bubbles rise takes steam with it', () => {
  const at = (down: number) => voidAt(profile(0.7, traffic(0, [5, 100 * down, 20], [0.2, -100 * down, 0], [10, 0, -20])), 2);
  assert(at(0.15) === 0, 'slower than a bubble, none');
  let last = 0;
  for (let v = 0.16; v < 1.5; v += 0.001) {
    const a = at(v);
    assert(Math.abs(a - last) < 0.01, `carry-under stepped ${last} -> ${a} at ${v} m/s`);
    last = a;
  }
  assert(at(0.6) > 0.05, `at 0.6 m/s it carries some: ${at(0.6)}`);
});

test('Boiling froths the water more towards the top; a fast stream does not slip', () => {
  const p = profile(0.8, traffic(30, [10, 0, -30]));
  assert(voidAt(p, 1) > 0 && voidAt(p, 1) < voidAt(p, 4) && voidAt(p, 4) < voidAt(p, 7), 'void rises with height');
  // Half steam by volume straight up through it, far faster than it drifts
  const fast = profile(0.5, traffic(0, [0, 1e5, 1e5], [10, -1e5, -1e5]));
  assertBetween(voidAt(fast, 5), 0.49, 0.51, 'void of a fast stream that is half steam');
});

test('The profile always holds the steam the node holds, and moves smoothly', () => {
  for (const ends of [
    [[5, 10, 20], [0.2, -10, 0], [10, 0, -20]], [[9, 40, 300], [0.2, -40, 0], [10, 0, -300]],
    [[5, 80, 40], [7, 5, 0], [0.2, -85, 0], [10, 0, -40]], [[2, 1, 3000], [10, -1, -3000]],
  ] as Array<Array<[number, number, number]>>) {
    for (const boil of [-5, 0, 40]) {
      const t = traffic(boil, ...ends);
      let last: number | undefined;
      // Fine steps, to tell a jump from a slope: at each one the waves let the
      // void change by no more than the filling is of the band they cover
      const N = 10000, most = 1.05 * HEIGHT / N / (2 * WAVES);
      for (let i = 1; i < N; i++) {
        const p = profile(i / N, t);
        const held = p.I[p.I.length - 1];
        assert(Math.abs(held - HEIGHT * (1 - i / N)) < 1e-6, `${held} m of steam in it at ${i / N} full`);
        assert([...p.a0, ...p.a1].every(a => a >= -1e-12 && a <= 1 + 1e-12), 'voids between 0 and 1');
        const s = reader.set(p, WAVES);
        assert(Math.abs(s.integral(HEIGHT) - held) < 1e-6, 'waves move water about, and make none');
        const drawn = s.at(6);
        assert(last === undefined || Math.abs(drawn - last) < most, `void at 6 m stepped ${last} -> ${drawn} at ${i / N} full, boiling ${boil}`);
        last = drawn;
        const y = profileLayers(p);
        const sum = y.liquid * y.liquidVoid + (y.froth - y.liquid) * y.frothVoid + (1 - y.froth) * y.spaceVoid;
        assert(Math.abs(sum * HEIGHT - held) < 1e-6, 'and the layers the views draw hold it too');
      }
    }
  }
});

test('Froth round a nozzle is not steam space, however much steam is in it', () => {
  const n = node(T72, 0.7);
  n.phaseTraffic = traffic(0, [5, 10, 20], [0.2, -10, 0], [10, 0, -20]);
  const level = nodeVoidProfile(n).level;
  assert(openingAboveLevel(n, 6, 0.4) === 0, 'half steam at 6 m, and still under the level');
  assert(openingAboveLevel(n, level + 0.3, 0.4) === 1, 'clear of it');
  assertBetween(openingAboveLevel(n, level, 0.4), 0.49, 0.51, 'half out of it');
});

test('The steam made by heat and flashing is what the steam tables say', () => {
  for (const [T, liquid, gas] of [[561, 0.6, {}], [400, 0.02, {}], [340, 0.5, { N2: 30000 }]] as Array<[number, number, { N2?: number }]>) {
    const n = node(T, liquid, gas), f = n.fluid;
    const mg = f.mass * f.quality;
    const ncg = { ...emptyGasComposition(), ...gas };
    const U = (f.mass - mg) * saturatedLiquidEnergy(T) + mg * saturatedVaporEnergy(T);
    const state = (dM: number, dU: number) => {
      const s = solveMixtureState(f.mass + dM, U + mixtureEnergy(ncg, T) + dU, VOLUME, ncg, T, WATER);
      return (f.mass + dM) * s.quality;
    };
    for (const [dM, dU] of [[0, 1e8], [-100, -100 * saturatedLiquidEnergy(T)], [50, 50 * 4e5]]) {
      const got = steamGrowth(n, dM, dU), want = state(dM, dU) - state(0, 0);
      assert(Math.abs(got - want) < 0.05 * Math.abs(want) + 0.05, `at ${T} K, dM=${dM} dU=${dU}: ${got} kg, tables ${want}`);
    }
  }
});

report('Phase settling');
