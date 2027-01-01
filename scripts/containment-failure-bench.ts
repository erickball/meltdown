/**
 * How a containment lets go: a closed building, gas or heat put in at a set
 * rate, and nothing else. No reactor, so what stops the pressure rising is the
 * leak, the burst or the wall taking heat, and the table says which.
 *
 *   npx tsx scripts/containment-failure-bench.ts [ramp|draw|burn|steam|data ...]
 *
 *   ramp    nitrogen at a steady rate that would reach the burst pressure of a
 *           leaktight building in 20 s to 30 days; concrete and steel
 *   draw    the same at one rate, over the spread of the wall's strength and of
 *           the burst's own size draw
 *   burn    heat put in over 5 s at 3 bar gauge, as by a hydrogen burn, for
 *           peaks of 0.9 to 1.5 times the burst pressure
 *   steam   decay-heat boiling, with the walls condensing it
 *   data    the leak curve against Sandia's models, and what rests on its guesses
 *
 * All of it takes a few minutes one after another; the parts can run side by side.
 * "air out" is over the whole run (twice the ramp, or until the building is down).
 * "needed" is the opening that would just hold the pressure level at burst,
 * against the source: a hole much above it was not sized by stopping the rise.
 */
import { addStandardOperators, createSimulationFromPlant, RK45Solver, setSimulationRandomSeed } from '../src/simulation';
import { createZeroRates, type ConstraintOperator, type FlowNodeRates, type RateOperator, type StateRates } from '../src/simulation/rk45-solver';
import { leakArea, leakId, tearOpening, wallStretch } from '../src/simulation/building-leakage';
import { getConvectionHeatRates } from '../src/simulation/operators/rate-operators';
import { breakConnectionId } from '../src/simulation/operators/burst-operator';
import { REBAR_YIELD_SHARE } from '../src/simulation/wall-sizing';
import { emptyGasComposition } from '../src/simulation/gas-properties';
import type { PlantComponent, PlantState } from '../src/types';
import type { SimulationState } from '../src/simulation/types';

const R = 8.314, ATM = 101325, HOUR = 3600, DAY = 86400, CD = 0.62;
const SIGMA_LN = 0.07;          // the wall's strength scatter (tube-strength.ts)
/** src/presets/pwr.json's bui-1, and a free-standing steel shell of the same size and rating. */
const BUILDINGS = {
  concrete: { shape: 'cylinder', diameter: 36, height: 45, steelFraction: 0.03623, steelForm: 'rebar', nqa1: true },
  steel: { shape: 'cylinder', diameter: 36, height: 45, steelFraction: 1, steelForm: 'plate', nqa1: true },
} as const;
type Kind = keyof typeof BUILDINGS;

interface Source { molPerS?: number; steamKgPerS?: number; watts?: number; until: number }
class SourceOperator implements RateOperator {
  name = 'BenchSource';
  constructor(private s: Source) {}
  computeRates(state: SimulationState): StateRates {
    const rates = createZeroRates();
    if (state.time >= this.s.until) return rates;
    const r: FlowNodeRates = { dMass: 0, dEnergy: 0 }, n = this.s.molPerS ?? 0, w = this.s.steamKgPerS ?? 0;
    // Nitrogen arrives at 293 K with its enthalpy, steam at 2.75 MJ/kg
    r.dMass += w;
    r.dEnergy += n * 3.5 * R * 293 + w * 2.75e6 + (this.s.watts ?? 0);
    if (n > 0) r.dNcg = { ...emptyGasComposition(), N2: n };
    rates.flowNodes.set('hall', r);
    return rates;
  }
}

interface Point { t: number; gauge: number; T: number; leak: number; leakFlow: number; hole: number; breakFlow: number; wallDuty: number; burst: boolean }
/** Every accepted step, after the burst and leak operators have had it. */
class Recorder implements ConstraintOperator {
  name = 'BenchRecorder';
  postAcceptOnly = true;
  points: Point[] = [];
  applyConstraints(state: SimulationState): SimulationState {
    const node = state.flowNodes.get('hall')!, wall = state.burstStates!.get('hall')!;
    const leak = state.flowConnections.find(c => c.id === leakId('hall'))!;
    const hole = state.flowConnections.find(c => c.id === breakConnectionId(wall));
    let wallDuty = 0;
    for (const [id, q] of getConvectionHeatRates()) if (id.startsWith('convection-hall')) wallDuty -= q;
    this.points.push({
      t: state.time, gauge: node.fluid.pressure - ATM, T: node.fluid.temperature,
      leak: leakArea(leak.leak!).total, leakFlow: leak.massFlowRate,
      hole: hole?.flowArea ?? 0, breakFlow: hole?.massFlowRate ?? 0, wallDuty, burst: wall.isBurst,
    });
    return state;
  }
}

interface Setup { kind: Kind; z?: number; gauge0?: number; seed?: number; tick?: number; source: (pBurst: number, V: number) => Source }
function build(o: Setup) {
  const b = BUILDINGS[o.kind], bar = 1.01325 + (o.gauge0 ?? 0) / 1e5;
  const component = {
    id: 'hall', type: 'building', label: 'Hall', position: { x: 0, y: 0 }, rotation: 0, elevation: 0,
    ...b, pressureRating: 4, fillLevel: 0, ports: [], sealing: 'containment',
    fluid: { temperature: 293, pressure: bar * 1e5, phase: 'vapor', quality: 1, flowRate: 0 },
    initialNcg: { N2: 0.78 * bar, O2: 0.21 * bar, Ar: 0.009 * bar, Xe: 1e-4 * bar },
  } as unknown as PlantComponent;
  setSimulationRandomSeed(o.seed ?? 0);
  const log = console.log, warn = console.warn;
  console.log = console.warn = () => {};
  const state = createSimulationFromPlant({
    components: new Map([['hall', component]]), connections: [], ambient: { temperature: 293.15, windSpeed: 0 },
  } as unknown as PlantState);
  console.log = log; console.warn = warn;
  const wall = state.burstStates!.get('hall')!, V = state.flowNodes.get('hall')!.volume;
  // The strength asked for, in place of the one drawn
  const factor = Math.exp(SIGMA_LN * (o.z ?? 0)) / wall.strengthFactor;
  wall.burstPressure *= factor;
  wall.strengthFactor *= factor;
  const recorder = new Recorder(), source = o.source(wall.burstPressure, V);
  const solver = new RK45Solver({});
  addStandardOperators(solver);
  solver.addRateOperator(new SourceOperator(source));
  solver.addConstraintOperator(recorder);
  return { state, solver, recorder, wall, V, source, xenon: state.flowNodes.get('hall')!.fluid.ncg!.Xe };
}

/** Mass flow per m2 of sharp-edged hole from air or nitrogen at `p` absolute, choked. */
const chokedFlux = (p: number, T: number, M = 0.0288) => CD * 0.685 * p / Math.sqrt(R / M * T);

function go(o: Setup, seconds: number) {
  const began = performance.now(), s = build(o);
  const log = console.log;
  console.log = () => {};
  let state = s.state, tick = o.tick ?? seconds / 500, burstAt: number | undefined, down: number | undefined;
  const failures: string[] = [];
  try {
    while (state.time < seconds && down === undefined) {
      if (o.tick !== undefined && state.time > s.source.until + 5) tick = 1;
      state = s.solver.advance(state, tick).state;
      failures.push(...(state.pendingEvents ?? []).filter(e => e.type !== 'component-burst').map(e => e.type));
      state.pendingEvents = [];
      const first = burstAt === undefined ? s.recorder.points.find(p => p.burst) : undefined;
      if (first) { burstAt = first.t; tick = Math.min(tick, 1); seconds = Math.max(seconds, burstAt + DAY); }
      if (burstAt !== undefined) down = s.recorder.points.find(p => p.t > burstAt! && p.gauge < 0.1 * s.wall.burstPressure)?.t;
    }
  } finally { console.log = log; }
  console.error(`    ${((performance.now() - began) / 1000).toFixed(1)} s, ${s.recorder.points.length} steps`);
  const pts = s.recorder.points, peak = pts.reduce((a, p) => p.gauge > a.gauge ? p : a), last = pts[pts.length - 1];
  const before = pts.filter(p => !p.burst), atBurst = pts.find(p => p.burst);
  return {
    ...s, pts, peak, last, atBurst, lastSound: before[before.length - 1], failures,
    hole0: atBurst?.hole, hole: Math.max(...pts.map(p => p.hole)), blowdown: down !== undefined ? down - burstAt! : undefined,
    xenonOut: (state.environmentalRelease?.Xe ?? 0) / s.xenon,
  };
}
type Result = ReturnType<typeof go>;

const span = (t?: number) => t === undefined ? '-' : t < 120 ? `${t.toFixed(1)} s` : t < 2 * HOUR ? `${(t / 60).toFixed(1)} min` : t < 2 * DAY ? `${(t / HOUR).toFixed(1)} h` : `${(t / DAY).toFixed(1)} d`;
const n = (x?: number, d = 3) => x === undefined ? '-' : x === 0 ? '0' : x.toPrecision(d);
function table(head: string[], rows: string[][]) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  for (const r of [head, ...rows]) console.log('  ' + r.map((c, i) => c.padStart(w[i])).join('  '));
  console.log();
}
const HEAD = ['case', 'bursts at', 'peak gauge', 'of burst', 'burst?', 'at', 'leak then cm2', 'needed cm2', 'first hole m2', 'final m2', 'hole/needed', 'blowdown', 'air out'];
function row(name: string, r: Result, molPerS?: number): string[] {
  const p = r.lastSound, M = 0.0288;
  const needed = molPerS !== undefined ? molPerS * 0.028 / chokedFlux(r.peak.gauge + ATM, r.peak.T, M) : undefined;
  return [name, `${(r.wall.burstPressure / 1e5).toFixed(2)}`, (r.peak.gauge / 1e5).toFixed(2), (r.peak.gauge / r.wall.burstPressure).toFixed(3),
    r.atBurst ? 'BURST' : 'held', span(r.atBurst?.t), n(p.leak * 1e4), n(needed && needed * 1e4), n(r.hole0), n(r.hole || undefined),
    n(needed && r.hole ? r.hole / needed : undefined), span(r.blowdown), `${(100 * r.xenonOut).toFixed(1)}%`];
}
/** Nitrogen that takes a leaktight building to its burst pressure in `time`, roughly (no heat of
 *  compression), and goes on as long again. */
const ramp = (time: number) => (pBurst: number, V: number): Source => ({ molPerS: pBurst * V / (R * 293) / time, until: 2 * time });
/** Heat over 5 s that takes air from 3 bar gauge to `reach` times burst at constant volume. */
const burnTo = (reach: number) => ({
  gauge0: 3e5, source: (pBurst: number, V: number): Source => ({ watts: 2.5 * (reach * pBurst - 3e5) * V / 5, until: 5 }),
});

const MODES: Record<string, () => void> = {
  ramp() {
    const times: Array<[string, number]> = [['20 s', 20], ['1 min', 60], ['5 min', 300], ['15 min', 900], ['20 min', 1200], ['30 min', 1800], ['1 h', HOUR], ['6 h', 6 * HOUR], ['1 d', DAY], ['3 d', 3 * DAY], ['30 d', 30 * DAY]];
    for (const kind of ['concrete', 'steel'] as const) {
      console.log(`RAMP, ${kind}: nitrogen at the rate that would reach the burst pressure in this time. Median strength.`);
      table(HEAD, times.map(([name, t]) => { const r = go({ kind, source: ramp(t) }, 2 * t); return row(name, r, r.source.molPerS); }));
    }
  },
  draw() {
    const rows: string[][] = [];
    for (const kind of ['concrete', 'steel'] as const) for (const [z, name] of [[-1.645, '5%'], [0, '50%'], [1.645, '95%']] as const) for (const seed of [1, 2, 3]) {
      const r = go({ kind, z, seed, source: ramp(600) }, 1200);
      rows.push(row(`${kind} ${name} seed ${seed}`, r, r.source.molPerS));
    }
    console.log('DRAW: ten minutes to burst, wall strength at three points of its spread, three seeds for the size of the hole');
    table(HEAD, rows);
  },
  burn() {
    const rows: string[][] = [];
    for (const kind of ['concrete', 'steel'] as const) for (const reach of [0.9, 1.02, 1.1, 1.3, 1.5]) rows.push(row(`${kind} ${reach} x`, go({ kind, ...burnTo(reach), tick: 0.02 }, 600)));
    // How long the steps are is not supposed to matter
    for (const tick of [0.005, 0.1, 0.5]) rows.push(row(`concrete 1.3 x, ${tick} s steps`, go({ kind: 'concrete', ...burnTo(1.3), tick }, 600)));
    console.log('BURN: 5 s of heat from 3 bar gauge, to this many times the burst pressure if nothing opened. Steps of 0.02 s at most.');
    table(HEAD, rows);
  },
  steam() {
    const rows = [10, 20, 40, 80].map(MW => {
      const r = go({ kind: 'concrete', source: () => ({ steamKgPerS: MW * 1e6 / 2.6e6, until: Infinity }) }, 5 * DAY);
      return [...row(`${MW} MW`, r), span(r.peak.t), n(r.peak.leakFlow), n(MW * 1e6 / 2.6e6), `${(r.peak.T - 273.15).toFixed(0)} C`, (r.peak.wallDuty / 1e6).toFixed(2)];
    });
    console.log('STEAM: decay-heat boiling into the concrete building. Leak against source at the peak, and heat going into the walls.');
    table([...HEAD, 'peak at', 'leak kg/s', 'source kg/s', 'gas', 'to walls MW'], rows);
  },
  data() {
    // % of the gas lost a day, and the opening, from a model this size at this share of its burst load
    const model = (gauge: number, share: number, envelope: number, V: number): string[] => {
      const a = envelope * tearOpening(share), p = gauge + ATM;
      return [(100 * wallStretch(share)).toFixed(2), n(a * 1e4), n(100 * DAY * chokedFlux(p, 293, 0.028) * a / (p * V * 0.028 / (R * 293)))];
    };
    // 1:6: 6.7 m across, 8 m of wall and a dome (from memory). Where it would have burst is not known: this is what the curve takes it for
    const at = 1 - (1 - REBAR_YIELD_SHARE) * (1 - (0.0175 - 0.002) / wallStretch(1)) ** 2;
    console.log('DATA: tears, against what was measured. The 1:6 point is what the curve is fitted to; the 1:4 model was prestressed, and is not.');
    table(['model', 'x design', 'share of burst', 'stretch %', 'cm2', '%/day', 'measured %/day'], [
      ['1:6 reinforced', '3.15', at.toFixed(3), ...model(1.0e6, at, 237, 358), '5000'],
      ['1:4 prestressed', '2.5', (2.5 / 3.6).toFixed(3), ...model(0.98e6, 2.5 / 3.6, 545, 1301), '1.5'],
      ['1:4 prestressed', '3.3', (3.3 / 3.6).toFixed(3), ...model(1.29e6, 3.3 / 3.6, 545, 1301), 'about 1000'],
    ]);
    const hall = build({ kind: 'concrete', source: () => ({ until: 0 }) });
    const envelope = hall.state.flowConnections.find(c => c.id === leakId('hall'))!.leak!.envelope, bursts = hall.wall.burstPressure;
    console.log(`This building, ${envelope.toFixed(0)} m2 and ${hall.V.toFixed(0)} m3. NUREG-1150 calls 93 cm2 a leak and over 930 cm2 a rupture.`);
    table(['share of burst', 'x rating', 'stretch %', 'cm2', '%/day'], [0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.99, 1].map(q =>
      [q.toFixed(2), (q * bursts / 4e5).toFixed(2), ...model(q * bursts, q, envelope, hall.V)]));
    console.log('What rests on the two guesses: the opening of a wall about to part, and the quickest ramp that it holds.');
    const fitted = 15e-4 / 237, stretched = 0.0155;
    table(['tears go as', 'bars part at', 'cm2', 'holds a ramp of'], [1, 2, 3].flatMap(power => [0.02, 0.04, 0.09].map(part => {
      const a = envelope * fitted * ((part - 0.002) / stretched) ** power, p = bursts + ATM;
      return [`stretch^${power}`, `${100 * part}%`, n(a * 1e4), span(bursts * hall.V * 0.028 / (R * 293) / (a * chokedFlux(p, 293, 0.028)))];
    })));
  },
};
const asked = process.argv.slice(2);
for (const m of asked) if (!(m in MODES)) throw new Error(`no such part as '${m}' (${Object.keys(MODES).join(', ')})`);
for (const m of asked.length ? asked : Object.keys(MODES)) MODES[m]();
