/**
 * Heat exchangers in sections (operators/sectioned-exchanger.ts): counterflow
 * against the textbook answer, in gas, water, salt and metal; the cold stream
 * leaving hotter than the hot one; what happens when a stream stops, turns
 * round or boils; the books; and the solver's steps.
 *
 *   npx tsx scripts/test-sectioned-exchanger.ts
 */
import { assert, assertBetween, buildSim, report, run, test, totalMassAndEnergy, type Sim } from './lib/sim-harness';
import { exchangerPairs, solveExchanger, type ExchangerAnswer, type SideAnswer } from '../src/simulation/operators/sectioned-exchanger';
import { convectionPairHeat, makeConvectionNodeProps } from '../src/simulation/operators/rate-operators';
import { coupledMeanDuties, generalMeanDuties } from '../src/simulation/operators/stiff-convection';
import { saturationPressure } from '../src/simulation/water-properties';
import { coolantById } from '../src/simulation/coolant';
import type { Connection, PlantComponent } from '../src/types';
import type { FlowNode, SimulationState } from '../src/simulation/types';

const near = (a: number, b: number, tol: number, what: string): void => assertBetween(a, b - Math.abs(b) * tol, b + Math.abs(b) * tol, what);

/** A stream: what it is, how hot and at what pressure (bar). */
interface Fluid { is: 'He' | 'water' | 'nitrate' | 'flibe' | 'lead' | 'lead-bismuth'; T: number; bar: number }
const H = 9;

const filling = (f: Fluid, side?: 'tube' | 'shell'): Record<string, unknown> => f.is === 'He'
  ? { fluid: { temperature: f.T, pressure: 100, phase: 'vapor', quality: 1, flowRate: 0 }, [side === 'shell' ? 'shellInitialNcg' : 'initialNcg']: { He: f.bar } }
  : { fluid: { temperature: f.T, pressure: f.bar * 1e5, phase: 'liquid', quality: 0, flowRate: 0, ...(f.is === 'water' ? {} : { coolant: f.is }) } };

/** A liquid stands at six tenths under gas, so that a tank can take some more. */
const standing = (f: Fluid): Record<string, unknown> => {
  if (f.is === 'He') return { ...filling(f), fillLevel: 0 };
  if (f.is !== 'water') return { ...filling(f), fillLevel: 0.6 };
  const own = saturationPressure(f.T);
  return { fillLevel: 0.6, initialNcg: { N2: f.bar - own / 1e5 }, fluid: { temperature: f.T, pressure: own, phase: 'two-phase', quality: 0, flowRate: 0 } };
};

const tank = (id: string, f: Fluid, volume = 4000): [string, PlantComponent] => [id, {
  id, type: 'tank', label: id, position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: Math.sqrt(4 * volume / 10 / Math.PI), height: 10,
  wallThickness: 3, pressureRating: 200, fillLevel: 1, ...standing(f),
  ports: [{ id: `${id}-a`, position: { x: 0, y: 0 }, direction: 'both' }],
} as unknown as PlantComponent];

interface Spec {
  tube: Fluid; shell: Fluid; tubes?: number; type?: 'straight' | 'helical' | 'utube'; model?: 'sectioned' | 'lumped'; bundles?: number;
  /** Where the tanks at each nozzle start, if not as the exchanger does. */
  ends?: Partial<Record<'t0' | 't1' | 's0' | 's1', Fluid>>;
  /** Opening between each tank and the exchanger, m2. */
  lines?: number; volume?: number; width?: number;
}

/** Tanks t0 and t1 on the tubes' two ends, s0 and s1 low and high on the shell. */
function rig(spec: Spec): Sim {
  const u = spec.type === 'utube', n = spec.bundles ?? 1;
  const tube = filling(spec.tube, 'tube'), shell = filling(spec.shell, 'shell');
  const suffix = (b: number): string => b > 0 ? `-b${b + 1}` : '';
  const hx = {
    id: 'hx', type: 'heatExchanger', label: 'hx', position: { x: 0, y: 0 }, rotation: 0, elevation: 0, width: spec.width ?? 3.2, height: H, orientation: 'vertical',
    hxType: spec.type ?? 'straight', tubeCount: spec.tubes ?? 6000, tubeOD: 0.019, tubePressureRating: 200, shellPressureRating: 200, pressureRating: 200,
    ...(spec.model === 'lumped' ? {} : { tubeModel: 'sectioned' }), ...(n > 1 ? { bundleCount: n } : {}),
    ...tube, ...shell, fluid: undefined, tubeFluid: tube.fluid, primaryFluid: tube.fluid, shellFluid: shell.fluid, secondaryFluid: shell.fluid,
    ports: [
      ...Array.from({ length: n }, (_, b) => [
        { id: `hx-tube-1${suffix(b)}`, position: { x: -0.5, y: H / 2 + 0.5 }, direction: 'both' },
        { id: `hx-tube-2${suffix(b)}`, position: { x: 0.5, y: u ? H / 2 + 0.5 : -H / 2 - 0.5 }, direction: 'both' }]).flat(),
      { id: 'hx-shell-1', position: { x: -1.6, y: H / 2 - 0.5 }, direction: 'both' }, { id: 'hx-shell-2', position: { x: 1.6, y: -H / 2 + 0.5 }, direction: 'both' },
    ],
  } as unknown as PlantComponent;
  const line = (from: string, port: string, up: number): Connection => ({
    fromComponentId: from, fromPortId: `${from}-a`, toComponentId: 'hx', toPortId: port, flowArea: spec.lines ?? 0.3, length: 3,
    fromElevation: 5, toElevation: up, resistanceCoeff: 2,
  } as unknown as Connection);
  return buildSim([
    tank('t0', spec.ends?.t0 ?? spec.tube, spec.volume), tank('t1', spec.ends?.t1 ?? spec.tube, spec.volume),
    tank('s0', spec.ends?.s0 ?? spec.shell, spec.volume), tank('s1', spec.ends?.s1 ?? spec.shell, spec.volume), ['hx', hx],
  ], [
    ...Array.from({ length: n }, (_, b) => [line('t0', `hx-tube-1${suffix(b)}`, 0), line('t1', `hx-tube-2${suffix(b)}`, u ? 0 : H)]).flat(),
    line('s0', 'hx-shell-1', 0.5), line('s1', 'hx-shell-2', H - 0.5),
  ]);
}

const sum = (q: number[]): number => q.reduce((a, b) => a + b, 0);

/** Holds the flows at these, kg/s up the exchanger (tubes: from their end 1). */
function hold(state: SimulationState, tube: number, shell: number): void {
  for (const c of state.flowConnections) {
    if (c.toNodeId.startsWith('hx-tube')) c.massFlowRate = (c.fromNodeId === 't0' ? 1 : -1) * tube;
    if (c.toNodeId === 'hx-shell') c.massFlowRate = (c.fromNodeId === 's0' ? 1 : -1) * shell;
  }
}
const nodeOf = (s: SimulationState, id: string): FlowNode => s.flowNodes.get(id)!;
const capacityOf = (f: Fluid, T: number): number => f.is === 'He' ? 5193 : coolantById(f.is === 'water' ? undefined : f.is).liquidSpecificHeat(T);

const leaves = (s: SideAnswer, up: boolean): number => s.faces[up ? s.faces.length - 1 : 0];
interface Settled { Q: number; tubeOut: number; shellOut: number; UA: number; ends: ExchangerAnswer }
/** Runs the metal and both nodes to where nothing changes, at held flows: Newton on the answers' own slopes. */
function settle(state: SimulationState, tube: number, shell: number): Settled {
  hold(state, tube, shell);
  const pairs = exchangerPairs(state).get('hx-tube')!;
  const metal = pairs.tube.map(p => state.thermalNodes.get(p.thermalNodeId)!), N = metal.length;
  const share = nodeOf(state, 'hx-tube').sections!.shellShare;
  let a!: ExchangerAnswer;
  const nodes = [nodeOf(state, 'hx-tube'), nodeOf(state, 'hx-shell')];
  for (let round = 0, worst = Infinity; worst > 1e-7; round++) {
    assert(round < 200, `did not settle: still ${worst.toExponential(1)} K a round`);
    a = solveExchanger(state, 'hx-tube', pairs, makeConvectionNodeProps(state), true);
    const sides = [a.tube, a.shell], flows = [tube, shell * share];
    // What the metal gathers is nothing, and what each side takes goes out with its stream
    const m = metal.map((_, k) => [
      ...metal.map((__, j) => a.tube.byWall[k][j] + a.shell.byWall[k][j]), a.tube.byNode[k], a.shell.byNode[k], -(a.tube.heat[k] + a.shell.heat[k])]);
    sides.forEach((s, i) => {
      const f = nodes[i].fluid, up = flows[i] > 0;
      const C = Math.abs(flows[i]) * (f.phase === 'vapor' ? 5193 : coolantById(f.coolant).liquidSpecificHeat(f.temperature));
      const row = metal.map((_, j) => s.byWall.reduce((t, w) => t + w[j], 0) - s.outByWall[j]);
      const own = sum(s.byNode) - s.outByNode;
      m.push([...row, i === 0 ? own : 0, i === 1 ? own : 0, C * (leaves(s, up) - leaves(s, !up)) - sum(s.heat)]);
    });
    for (let k = 0; k < N + 2; k++) {
      const best = m.reduce((p, r, i) => i > k && Math.abs(r[k]) > Math.abs(m[p][k]) ? i : p, k);
      [m[k], m[best]] = [m[best], m[k]];
      m.forEach((r, i) => { if (i !== k) { const x = r[k] / m[k][k]; for (let j = k; j < N + 3; j++) r[j] -= x * m[k][j]; } });
    }
    const change = m.map((r, k) => r[N + 2] / r[k]), scale = Math.min(1, 40 / Math.max(...change.map(Math.abs)));
    metal.forEach((w, k) => { w.temperature += scale * change[k]; });
    nodes.forEach((n, i) => { n.fluid.temperature += scale * change[N + i]; });
    worst = Math.max(...change.map(Math.abs));
  }
  // (The films differ along the tubes: what counts is what they pass in series, added up)
  return { Q: a.tube.heat.reduce((s, q) => s + q, 0), tubeOut: leaves(a.tube, tube > 0), shellOut: leaves(a.shell, shell > 0), UA: metal.reduce((s, _, k) => s + 1 / (1 / a.tube.films[k] + 1 / a.shell.films[k]), 0), ends: a };
}
const counterflow = (n: number, c: number): number => Math.abs(1 - c) < 1e-6 ? n / (1 + n) : (1 - Math.exp(-n * (1 - c))) / (1 - c * Math.exp(-n * (1 - c)));
const parallel = (n: number, c: number): number => (1 - Math.exp(-n * (1 + c))) / (1 + c);
const oneShellTwoTube = (n: number, c: number): number => {
  const r = Math.sqrt(1 + c * c), e = Math.exp(-n * r);
  return 2 / (1 + c + r * (1 + e) / (1 - e));
};

const PAIRS: Array<[string, Fluid, Fluid, number, number]> = [
  ['helium heating helium', { is: 'He', T: 1000, bar: 70 }, { is: 'He', T: 500, bar: 70 }, 100, 100],
  ['helium heating nitrate', { is: 'He', T: 1013, bar: 70 }, { is: 'nitrate', T: 571, bar: 3 }, 122, 620],
  ['helium heating FLiBe', { is: 'He', T: 1100, bar: 70 }, { is: 'flibe', T: 800, bar: 3 }, 100, 250],
  ['lead heating helium', { is: 'lead', T: 950, bar: 3 }, { is: 'He', T: 650, bar: 70 }, 3000, 70],
  ['lead-bismuth heating nitrate', { is: 'lead-bismuth', T: 750, bar: 3 }, { is: 'nitrate', T: 560, bar: 3 }, 2000, 200],
  ['water heating water', { is: 'water', T: 560, bar: 155 }, { is: 'water', T: 450, bar: 155 }, 1000, 1100],
];
for (const [name, hot, cold, wHot, wCold] of PAIRS) {
  for (const [way, sign, law] of [['counterflow', -1, counterflow], ['parallel flow', 1, parallel]] as const) {
    test(`${name}, ${way}: the textbook effectiveness`, () => {
      const { state } = rig({ tube: hot, shell: cold });
      const s = settle(state, sign * wHot, wCold);
      const Ch = wHot * capacityOf(hot, nodeOf(state, 'hx-tube').fluid.temperature), Cc = wCold * capacityOf(cold, nodeOf(state, 'hx-shell').fluid.temperature);
      const least = Math.min(Ch, Cc), ntu = s.UA / least, got = -s.Q / least / (hot.T - cold.T), want = law(ntu, least / Math.max(Ch, Cc));
      assertBetween(got - want, -0.003, 0.003, `effectiveness ${got.toFixed(4)} against ${want.toFixed(4)} at NTU ${ntu.toFixed(2)}`);
      near(-s.Q, s.ends.shell.heat.reduce((a, q) => a + q, 0), 1e-6, 'one side against the other');
      if (way === 'parallel flow') assert(s.shellOut <= s.tubeOut + 1e-6, 'parallel streams crossed');
    });
  }
}

const HOT: Fluid = { is: 'water', T: 560, bar: 155 }, COLD: Fluid = { is: 'water', T: 450, bar: 155 };
const HELIUM: Fluid = { is: 'He', T: 1013, bar: 70 }, SALT: Fluid = { is: 'nitrate', T: 571, bar: 3 }, GAS: Fluid = { is: 'He', T: 620, bar: 70 };

test('helium from 740 C heats salt from 298 to past 550 C and leaves at under 400, in one exchanger', () => {
  const s = settle(rig({ tube: HELIUM, shell: SALT, tubes: 12000, width: 4.5 }).state, -122, 480);
  assert(s.shellOut > 823 && s.tubeOut < 673, `salt leaves at ${(s.shellOut - 273).toFixed(0)} C, helium at ${(s.tubeOut - 273).toFixed(0)}`);
});

test('a U-tube is one shell pass and two tube passes, either way round', () => {
  for (const way of [1, -1]) {
    const { state } = rig({ tube: PAIRS[0][1], shell: PAIRS[0][2], type: 'utube', tubes: 8000, width: 4 }), s = settle(state, way * 100, 100);
    const C = 100 * 5193, want = oneShellTwoTube(s.UA / C, 1), got = -s.Q / C / 500;
    assertBetween(got - want, -0.003, 0.003, `effectiveness ${got.toFixed(4)} against ${want.toFixed(4)} at NTU ${(s.UA / C).toFixed(2)}`);
  }
});

test('bundles side by side share the shell\'s stream', () => {
  const one = settle(rig({ tube: HELIUM, shell: SALT }).state, -120, 480), { state } = rig({ tube: HELIUM, shell: SALT, bundles: 2 });
  assert(exchangerPairs(state).size === 2, 'two bundles');
  near(2 * settle(state, -60, 480).Q, one.Q, 1e-6, 'heat in two halves');
});

/** Metal hot at one end and cold at the other, nodes apart. */
function uneven(s: SimulationState): void {
  exchangerPairs(s).get('hx-tube')!.tube.forEach((p, k) => { s.thermalNodes.get(p.thermalNodeId)!.temperature = 620 + 35 * k + 8 * (k % 3); });
  nodeOf(s, 'hx-tube').fluid.temperature = 840; nodeOf(s, 'hx-shell').fluid.temperature = 690;
}
const duty = (s: SimulationState, side: 'tube' | 'shell'): number[] => {
  const cache = makeConvectionNodeProps(s);
  return exchangerPairs(s).get('hx-tube')![side].map(p => convectionPairHeat(s, p, cache));
};

test('with no flow it is the lumped law, by natural convection', () => {
  const { state } = rig({ tube: HELIUM, shell: SALT });
  // Metal at one temperature, then 360 K from end to end: a free film goes by
  // its own difference, so how the metal varies shows there, and only there
  for (const [stretch, tol] of [[0, 1e-9], [1, 0.25]]) {
    uneven(state); hold(state, 0, 0);
    const pairs = exchangerPairs(state).get('hx-tube')!;
    for (const p of pairs.tube) { const w = state.thermalNodes.get(p.thermalNodeId)!; w.temperature = 780 + stretch * (w.temperature - 780); }
    const cache = makeConvectionNodeProps(state);
    for (const side of ['tube', 'shell'] as const) {
      const lumped = sum(pairs[side].map(p => convectionPairHeat(state, { ...p, section: undefined }, cache)));
      near(sum(duty(state, side)), lumped, tol, `${side} side`);
      assert(Math.abs(lumped) > 1e5, 'some heat');
    }
  }
});

test('a stream that stops and turns round has no step in its heat', () => {
  const { state } = rig({ tube: HELIUM, shell: SALT });
  uneven(state);
  const at = (w: number): number[] => { hold(state, w, w); return [...duty(state, 'tube'), ...duty(state, 'shell')]; };
  const size = Math.max(...at(0).map(Math.abs));
  for (const small of [1e-3, 1e-6]) {
    const jump = Math.max(...at(small).map((q, i) => Math.abs(q - at(-small)[i])));
    assert(jump < 30 * small * size, `${jump.toFixed(1)} W across +-${small} kg/s, of ${size.toFixed(0)} W`);
  }
});

test('turning one stream round makes counterflow parallel', () => {
  const { state } = rig({ tube: HELIUM, shell: SALT });
  const against = settle(state, -120, 480), along = settle(state, 120, 480);
  assert(against.shellOut > against.tubeOut && along.shellOut < along.tubeOut, 'crossed one way, not the other');
});

/** But for how each film itself moves with the temperature of its fluid: little in helium, more in salt. */
test('a boiling side, and a condensing one, is at its saturation temperature all along', () => {
  // (Shell nearly still: what boils stirs more than the flow carries)
  for (const wall of [620, 560]) {
    const { state } = rig({ tube: HOT, shell: COLD }), shell = nodeOf(state, 'hx-shell'), T = 590, p = saturationPressure(T);
    const q = 0.1;
    shell.fluid = { ...shell.fluid, temperature: T, pressure: p, phase: 'two-phase', quality: q, mass: shell.volume * 150 };
    exchangerPairs(state).get('hx-tube')!.shell.forEach((c, k) => { state.thermalNodes.get(c.thermalNodeId)!.temperature = wall + k; });
    hold(state, 100, 20);
    const cache = makeConvectionNodeProps(state), pairs = exchangerPairs(state).get('hx-tube')!.shell;
    const now = duty(state, 'shell');
    pairs.forEach((c, k) => near(now[k], convectionPairHeat(state, { ...c, section: undefined }, cache), 0.05, `zone ${k}, metal at ${wall} K`));
  }
});

test('metal too hot to be wetted does not upset the slopes', () => {
  // Past the peak of the boiling curve, where more superheat gives less heat
  const { state } = rig({ tube: HELIUM, shell: COLD }), shell = nodeOf(state, 'hx-shell');
  shell.fluid = { ...shell.fluid, temperature: 546, pressure: saturationPressure(546), phase: 'two-phase', quality: 0.01, mass: shell.volume * 450 };
  const pairs = exchangerPairs(state).get('hx-tube')!;
  pairs.shell.forEach((c, k) => { state.thermalNodes.get(c.thermalNodeId)!.temperature = 560 + 20 * k; });
  hold(state, -100, 200);
  const a = solveExchanger(state, 'hx-tube', pairs, makeConvectionNodeProps(state), true).shell;
  assert(a.byWall.some((row, k) => row[k] < 0), 'some of the metal is past the peak');
  const most = 20 * Math.max(...a.films);
  for (const v of [...a.byWall.flat(), ...a.byNode, ...a.outByWall, a.outByNode]) assert(Math.abs(v) < most, `a slope of ${v.toExponential(1)} W/K`);
});

test('the slopes the solver is given are the duties\' own', () => {
  for (const [shell, type, tol] of [[GAS, 'straight', 0.05], [GAS, 'utube', 0.05], [SALT, 'straight', 0.16], [SALT, 'utube', 0.16]] as const) {
    const { state } = rig({ tube: HELIUM, shell, type }), pairs = exchangerPairs(state).get('hx-tube')!;
    settle(state, -120, 480);
    const solve = (slopes = false): ExchangerAnswer => solveExchanger(state, 'hx-tube', pairs, makeConvectionNodeProps(state), slopes);
    const a = solve(true), h = 0.05;
    const scale = Math.max(...a.shell.byWall.flat().map(Math.abs));
    pairs.tube.forEach((p, j) => {
      const metal = state.thermalNodes.get(p.thermalNodeId)!, T = metal.temperature;
      metal.temperature = T + h; const up = solve(); metal.temperature = T - h; const down = solve(); metal.temperature = T;
      for (const side of ['tube', 'shell'] as const) a[side].byWall.forEach((row, k) => {
        const own = (up[side].heat[k] - down[side].heat[k]) / (2 * h);
        assertBetween(row[j] - own, -tol * scale, tol * scale, `${shell.is}, ${type}, ${side} ${k} by metal ${j}`);
      });
    });
  }
});

test('the general step-mean is the symmetric one where both apply', () => {
  const C = [2e5, 3e6, 8e5], F = [4e6, -1e6, 2e5], edges = [{ from: 0, to: 1, g: 5e6, q0: 3e6 }, { from: 0, to: 2, g: 2e5, q0: -1e5 }];
  for (const dt of [0.01, 1, 60]) {
    const a = coupledMeanDuties(C, F, edges, dt);
    const b = generalMeanDuties(C, F, edges.map(e => ({ ...e, slopes: new Map([[e.from, e.g], [e.to, -e.g]]) })), new Map(), dt);
    a.forEach((q, i) => near(b[i], q, 1e-6, `duty ${i} at ${dt} s`));
  }
});

// --- In a running plant ----------------------------------------------------

const heat = (s: SimulationState): number => totalMassAndEnergy(s).energy
  + [...s.thermalNodes.values()].reduce((a, n) => a + n.mass * n.specificHeat * n.temperature, 0);

/** Runs with each tank put back as it was every tick, so that the flows hold. */
function runFed(sim: Sim, seconds: number): void {
  const ends = ['t0', 't1', 's0', 's1'].map(id => [id, structuredClone(nodeOf(sim.state, id).fluid)] as const);
  run(sim, seconds, 0.5, s => { for (const [id, fluid] of ends) nodeOf(s, id).fluid = structuredClone(fluid); });
}
const from = (s: SimulationState, id: string): number => s.flowConnections.filter(c => c.fromNodeId === id).reduce((a, c) => a + c.massFlowRate, 0);
const drive = (f: Fluid, more: number): Fluid => ({ ...f, bar: f.bar + more });
const steps = (sim: Sim): number => sim.solver.getMetrics().totalSteps;

const LEAD: Fluid = { is: 'lead', T: 800, bar: 6 };
const LIVE: Array<[string, Spec]> = [
  ['helium and salt', { tube: HELIUM, shell: SALT, ends: { t1: drive(HELIUM, 0.3), s0: drive(SALT, 2) }, lines: 0.1 }],
  ['water and water', { tube: HOT, shell: COLD, ends: { t1: drive(HOT, 0.5), s0: drive(COLD, 1.2) }, lines: 0.05 }],
  ['lead and helium', { tube: LEAD, shell: GAS, ends: { t1: drive(LEAD, 4), s0: drive(GAS, 0.5) }, lines: 0.03, tubes: 2000, width: 2 }],
];
for (const [name, spec] of LIVE) {
  test(`running, ${name}: each side's stream carries what the metal passes, in steps as long as the lumped one's`, () => {
    const big = { ...spec, volume: 40000 }, sim = rig(big), lumped = rig({ ...big, model: 'lumped' }), taken: number[] = [];
    for (const s of [sim, lumped]) { runFed(s, 90); const n = steps(s); runFed(s, 20); taken.push(steps(s) - n); }
    const { state } = sim, hot = nodeOf(state, 'hx-tube').streamProfile!, cold = nodeOf(state, 'hx-shell').streamProfile!;
    const gives = -sum(duty(state, 'tube')), takes = sum(duty(state, 'shell'));
    console.log(`  ${name}: hot ${from(state, 't1').toFixed(1)} kg/s ${hot[10].toFixed(1)} -> ${hot[0].toFixed(1)} K, cold ${from(state, 's0').toFixed(1)} kg/s ` +
      `${cold[0].toFixed(1)} -> ${cold[10].toFixed(1)} K, ${(gives / 1e6).toFixed(2)}/${(takes / 1e6).toFixed(2)} MW; steps ${taken[0]}, ${taken[1]} lumped ` +
      `(${nodeOf(lumped.state, 'hx-tube').fluid.temperature.toFixed(1)}, ${nodeOf(lumped.state, 'hx-shell').fluid.temperature.toFixed(1)} K)`);
    near(gives, takes, 0.02, 'heat through the metal');
    assert(taken[0] <= 1.3 * taken[1] + 20, `${taken[0]} steps against ${taken[1]} lumped`);
  });
}

test('with the tanks shut in, helium and heat are kept', () => {
  const helium = (s: SimulationState): number => [...s.flowNodes.values()].reduce((a, n) => a + (n.isBoundary ? 0 : n.fluid.ncg?.He ?? 0), 0);
  for (const model of ['sectioned', 'lumped'] as const) {
    const sim = rig({ tube: HELIUM, shell: GAS, ends: { t1: drive(HELIUM, 2), s0: drive(GAS, 2) }, lines: 0.1, volume: 200, model });
    const m0 = helium(sim.state), e0 = heat(sim.state), w0 = totalMassAndEnergy(sim.state).mass;
    run(sim, 20, 0.25);
    console.log(`  ${model}: helium ${(helium(sim.state) / m0 - 1).toExponential(1)}, heat ${(heat(sim.state) / e0 - 1).toExponential(1)}, steam ${(totalMassAndEnergy(sim.state).mass / w0 - 1).toExponential(1)}`);
    near(helium(sim.state), m0, 1e-9, `${model}: helium`); near(heat(sim.state), e0, 1e-5, `${model}: heat`);
  }
});

report('sectioned heat exchanger');
