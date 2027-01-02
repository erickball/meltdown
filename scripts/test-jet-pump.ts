/**
 * Jet pumps (src/simulation/operators/jet-pump.ts):
 *
 *  - the throat's balance is the textbook's head ratio against flow ratio
 *  - whichever way each stream runs, the pump gives out no more mechanical
 *    energy than it gets, and its slopes are those of its drops
 *  - in a plant it settles where that balance says, on short steps and long
 *  - with the drive shut it is a loss, and lets water back
 *  - a hot suction cannot be drawn on without limit: the throat chokes
 *
 * Usage: npx tsx scripts/test-jet-pump.ts
 */
import { buildSimFromPlantJson, flowRate } from './lib/sim-harness';
import { jetPumpAreas, jetPumpPorts } from '../src/jet-pump-geometry';
import { jetPumpDrop, type JetPumpState } from '../src/simulation/operators/jet-pump';
import { computeConnectionHydraulics } from '../src/simulation/operators/connection-hydraulics';
import { componentDefinitions } from '../src/construction/component-config';
import { applyScenarioAction } from '../src/simulation/scenario';
import { saturationPressure } from '../src/simulation/water-properties';

const say = console.log;
console.log = () => {};
let failed = 0;
const check = (ok: boolean, what: string): void => { say(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// --- The throat by itself ----------------------------------------------------------
// Ten of a BWR/4's pumps
const SHAPE = { units: 10, nozzleDiameter: 0.0798, throatDiameter: 0.2078, outletDiameter: 0.48, height: 5.8,
  nozzleLoss: 0.05, suctionLoss: 0.1, diffuserLoss: 0.25 };
const areas = jetPumpAreas({ id: 'jet-1', ...SHAPE });
const bwr: JetPumpState = { nozzleArea: areas.nozzle, throatArea: areas.throat, nozzleLoss: 0.05, suctionLoss: 0.1, diffuserLoss: 0.25 };
const drops = (j: JetPumpState, drive: number, suction: number, rho = 745) =>
  jetPumpDrop(j, { drive, suction, rhoDrive: rho, rhoSuction: rho, rhoThroat: rho });

// Gosline and O'Brien's equation, with b = nozzle over throat area and everything over the jet's velocity head
const textbook = (j: JetPumpState, M: number): number => {
  const b = j.nozzleArea / j.throatArea, c = 1 - b;
  const rise = 2 * b + 2 * (M * b) ** 2 / c - (1 + j.diffuserLoss) * b * b * (1 + M) ** 2;
  return (rise - (1 + j.suctionLoss) * (M * b / c) ** 2) / (1 + j.nozzleLoss - rise);
};
let worst = 0;
for (let M = 0; M <= 4; M += 0.25) {
  const d = drops(bwr, 2140, 2140 * M);
  worst = Math.max(worst, Math.abs(-d.suction / d.drive - textbook(bwr, M)));
}
check(worst < 1e-9, `head ratio against flow ratio is the textbook's (off by ${worst.toExponential(1)} at most)`);
const lift = -drops(bwr, 2140, 4160).suction / 6895;
check(lift > 20 && lift < 30, `a BWR/4's pumps lift the suction flow by ${lift.toFixed(1)} psi at their rated flows`);

let seed = 1;
const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
let gains = 0, slopes = 0;
for (let k = 0; k < 20000; k++) {
  const r = 0.03 + 0.5 * random();
  const j: JetPumpState = { nozzleArea: r, throatArea: 1, nozzleLoss: 0.2 * random(), suctionLoss: 0.3 * random(), diffuserLoss: 0.5 * random() };
  const d = (random() * 2 - 1) * 1e4, s = (random() * 2 - 1) * 4e4, at = drops(j, d, s);
  if (d * at.drive + s * at.suction < 0) gains++;
  const h = 0.01;
  for (const of of ['drive', 'suction'] as const) for (const by of ['drive', 'suction'] as const) {
    const up = drops(j, d + (by === 'drive' ? h : 0), s + (by === 'suction' ? h : 0))[of];
    const down = drops(j, d - (by === 'drive' ? h : 0), s - (by === 'suction' ? h : 0))[of];
    if (Math.abs((up - down) / (2 * h) - at.slope[of][by]) > 1e-3 * (1 + Math.abs(at.slope[of][by])) && Math.abs(d + s) > 1) slopes++;
  }
}
check(gains === 0, `no more energy out than in, 20000 throats with their streams either way (${gains} gave some)`);
check(slopes === 0, `slopes are the drops' own (${slopes} were not)`);

// --- In a plant -------------------------------------------------------------------------
// Three large tanks, level with each other and under gas: drive, suction and what it pumps into
// (a tank part full says what its steam is at, and its gas comes on top)
const bar = 1e5, T_COLD = 320;
function rig(over: { drive: number; lift: number; suction?: number; T?: number }, opening = 1) {
  const P = (over.suction ?? 10) * bar, T = over.T ?? T_COLD;
  const tank = (id: string, x: number, pressure: number, temperature: number) => [id, {
    id, type: 'tank', label: id, position: { x, y: 0 }, rotation: 0, elevation: 0, width: 30, height: 20, pressureRating: 200,
    fillLevel: 0.5, fluid: { temperature, pressure: saturationPressure(temperature), phase: 'two-phase', quality: 0, flowRate: 0 },
    initialNcg: { N2: (pressure - saturationPressure(temperature)) / bar }, ports: [{ id: `${id}-a`, position: { x: 0, y: 0 }, direction: 'both' }, { id: `${id}-b`, position: { x: 15, y: 0 }, direction: 'both' }],
  }];
  const liquid = (pressure: number) => ({ temperature: T_COLD, pressure, phase: 'liquid', quality: 0, flowRate: 0 });
  return buildSimFromPlantJson({
    components: [
      tank('tank-1', 0, P + over.drive * bar, T_COLD), tank('tank-2', 60, P, T), tank('tank-3', 120, P + over.lift * bar, T_COLD),
      ['valve-1', { id: 'valve-1', type: 'valve', label: 'v', position: { x: 30, y: 0 }, rotation: 0, elevation: 5.8, valveType: 'gate', diameter: 0.66,
        opening, pressureRating: 200, volume: 2, fluid: liquid(P + over.drive * bar),
        ports: [{ id: 'valve-1-in', position: { x: -0.3, y: 0 }, direction: 'in' }, { id: 'valve-1-out', position: { x: 0.3, y: 0 }, direction: 'out' }] }],
      ['jet-1', { id: 'jet-1', type: 'jetPump', label: 'j', position: { x: 60, y: 30 }, rotation: 0, elevation: 0, ...SHAPE, width: 7, fillLevel: 1,
        pressureRating: 200, fluid: liquid(P), ports: jetPumpPorts('jet-1', SHAPE) }],
    ],
    connections: [
      { fromComponentId: 'tank-1', fromPortId: 'tank-1-a', toComponentId: 'valve-1', toPortId: 'valve-1-in', fromElevation: 1, toElevation: 0.33, flowArea: 0.34, length: 10, resistanceCoeff: 1 },
      { fromComponentId: 'valve-1', fromPortId: 'valve-1-out', toComponentId: 'jet-1', toPortId: 'jet-1-drive', fromElevation: 0.33, flowArea: 0.34, length: 10, resistanceCoeff: 1 },
      { fromComponentId: 'tank-2', fromPortId: 'tank-2-a', toComponentId: 'jet-1', toPortId: 'jet-1-suction', fromElevation: 5.8, length: 1 },
      { fromComponentId: 'jet-1', fromPortId: 'jet-1-discharge', toComponentId: 'tank-3', toPortId: 'tank-3-a', toElevation: 0, flowArea: 1.8, length: 5, resistanceCoeff: 1 },
    ],
  } as never);
}
type Sim = ReturnType<typeof rig>;
const goOn = (sim: Sim, seconds: number, dt: number): void => {
  for (const end = sim.state.time + seconds; sim.state.time < end - 1e-9;) {
    sim.state = sim.solver.advance(sim.state, dt).state;
    sim.state.pendingEvents = [];
  }
};
const flows = (sim: Sim): [number, number] => [flowRate(sim.state, 'valve-1', 'jet-1'), flowRate(sim.state, 'tank-2', 'jet-1')];

const found: [number, number][] = [];
for (const dt of [0.02, 0.5]) {
  const sim = rig({ drive: 13, lift: 1 });
  goOn(sim, 5, dt);
  const [d, s] = flows(sim), at = drops(bwr, d, s, 989);
  found.push([d, s]);
  // What the plant asks for is what stands against the suction line
  const suction = sim.state.flowConnections.find(c => c.fromNodeId === 'tank-2')!;
  const h = computeConnectionHydraulics(sim.state, suction, sim.state.flowNodes.get('tank-2')!, sim.state.flowNodes.get('jet-1')!);
  const want = -(h.dP_pressure + h.dP_gravity + h.dP_friction);
  check(Math.abs(-at.suction / want - 1) < 0.05,
    `steps of ${dt} s: ${d.toFixed(0)} kg/s drives ${s.toFixed(0)}, which the throat lifts ${(-at.suction / bar).toFixed(2)} bar and the plant needs ${(want / bar).toFixed(2)}`);
}
check(Math.abs(found[0][1] / found[1][1] - 1) < 0.01 && Math.abs(found[0][0] / found[1][0] - 1) < 0.01, `the same on both (${found.map(f => f.map(v => v.toFixed(0)).join(' and ')).join('; ')})`);

{
  const sim = rig({ drive: 13, lift: 1 });
  goOn(sim, 5, 0.25);
  applyScenarioAction(sim.state, { kind: 'valve', id: 'valve-1', position: 0 });
  goOn(sim, 60, 0.25);
  const [d, s] = flows(sim), at = drops(bwr, 0, s, 989);
  check(Math.abs(d) < 1 && s < -500 && at.suction < 0 && -at.suction < 1.2 * bar, `drive shut: ${s.toFixed(0)} kg/s runs back through it against the 1 bar it was lifting`);
}
{
  // Water just short of boiling, a few metres over the nozzle: the harder it is drawn on, the nearer to boiling in the throat
  const cold = rig({ drive: 13, lift: 0, suction: 10 }), hot = rig({ drive: 13, lift: 0, suction: 10, T: 451 });
  for (const sim of [cold, hot]) goOn(sim, 3, 0.1);
  const line = hot.state.flowConnections.find(c => c.fromNodeId === 'tank-2')!;
  check(flows(hot)[1] < 0.9 * flows(cold)[1], `near boiling it draws ${flows(hot)[1].toFixed(0)} kg/s where cold water gives ${flows(cold)[1].toFixed(0)}${line.isChoked ? ', choked' : ''}`);
}

{
  // What the dialog says of a BWR/4's pump
  const options = componentDefinitions['jet-pump'].options as any[];
  const shown = options.find(o => o.name === 'bestRatio').calculate(Object.fromEntries(options.map(o => [o.name, o.default])));
  const [, ratio, percent] = /^([\d.]+) \((\d+)%\)$/.exec(shown) ?? [];
  check(+ratio > 1 && +ratio < 3 && +percent > 25 && +percent < 35, `the dialog's best flow ratio reads ${shown}`);
}

if (failed) { say(`\n${failed} FAILED`); process.exit(1); }
say('\nAll jet pump checks passed');
