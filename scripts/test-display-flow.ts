/**
 * Pipe contents tracker (src/render/display-flow.ts)
 *
 * The renderer colours a line with its donor node's fluid. Picking the donor
 * from the instantaneous flow sign strobes any line that sloshes about zero
 * net flow - the old Xe-100 steam generator's stub up to its shut tube-leak
 * valve reversed ~38 times a second. The tracker instead follows which end's
 * fluid the pipe is actually full of. These tests pin that behaviour and
 * then measure the real preset.
 *
 * Usage: npx tsx scripts/test-display-flow.ts [--preset]
 *   --preset  also runs the Xe-100 preset (slow, ~40s) and reports how often
 *             each line's displayed donor changes, tracked vs unfiltered.
 */

import { test, assert, report, buildSimFromFile, run } from './lib/sim-harness';
import { PipeContentsTracker, lineFluid } from '../src/render/display-flow';
import { drawAtEnd, drawCompositionAt } from '../src/simulation/operators/connection-hydraulics';
import { saturatedLiquidDensity, saturatedVaporDensity, saturationPressure } from '../src/simulation/water-properties';
import { getFluidColor } from '../src/render/colors';
import type { SimulationState, FlowConnection, FlowNode } from '../src/simulation/types';

const PIPE_AREA = 0.01;    // m²
const PIPE_LENGTH = 5;     // m  -> 0.05 m³ of pipe
const RHO = 500;           // kg/m³ node inventory (mass/volume)
/** Mass that fills the test pipe end to end. Not PIPE_AREA*LENGTH*RHO: the
 *  tracker moves the interface at the DRAW density from the water tables,
 *  which is the density of the liquid it is actually pushing, not the
 *  node's mass/volume inventory. */
const PIPE_MASS = PIPE_AREA * PIPE_LENGTH * 500;

function node(id: string): FlowNode {
  return {
    id,
    volume: 1,
    fluid: { mass: RHO, temperature: 400, pressure: 1e6, phase: 'liquid', quality: 0 },
  } as unknown as FlowNode;
}

/** One connection between two single-phase liquid nodes, at `massFlowRate`. */
function fakeState(time: number, massFlowRate: number): SimulationState {
  const conn = {
    id: 'c', fromNodeId: 'a', toNodeId: 'b', massFlowRate,
    flowArea: PIPE_AREA, length: PIPE_LENGTH, fromElevation: 0, toElevation: 0,
  } as unknown as FlowConnection;
  return {
    time,
    flowConnections: [conn],
    flowNodes: new Map([['a', node('a')], ['b', node('b')]]),
  } as unknown as SimulationState;
}

/** Feed a flow signal sampled every `dt`; return the donor-end history. */
function ends(signal: (t: number) => number, duration: number, dt: number): string[] {
  const tracker = new PipeContentsTracker();
  const out: string[] = [];
  for (let t = 0; t <= duration + 1e-9; t += dt) {
    const state = fakeState(t, signal(t));
    tracker.update(state);
    out.push(tracker.donorEnd(state.flowConnections[0]));
  }
  return out;
}

function changes(s: string[]): number {
  let n = 0;
  for (let i = 1; i < s.length; i++) if (s[i] !== s[i - 1]) n++;
  return n;
}

test('sloshing that never flushes the line leaves the colour fixed', () => {
  // +-1 kg/s reversing at 5 Hz sweeps 0.1 kg per half cycle, well under the
  // 25 kg the pipe holds: exactly the dead-leg case that used to strobe
  const s = ends(t => (Math.floor(t * 10) % 2 === 0 ? 1 : -1), 60, 0.02);
  assert(changes(s) === 0, `displayed donor changed ${changes(s)} times`);
});

test('a zero-mean slosh BIGGER than the line does flush it both ways', () => {
  // 5000 kg/s for 0.1 s each way moves 500 kg through a 25 kg line: the line
  // really is being replaced twice a cycle and the colour should say so
  const s = ends(t => (Math.floor(t * 5) % 2 === 0 ? 5000 : -5000), 10, 0.02);
  assert(changes(s) > 5, 'a line that is genuinely flushed both ways never changed');
});

test('a real reversal changes the colour after one pipe volume', () => {
  const dt = 0.02;
  const w = PIPE_MASS;   // kg/s, reversing at t=20
  const rho = drawCompositionAt(node('a'), 0, w).rho;
  const sweepTime = (PIPE_AREA * PIPE_LENGTH) / (w / rho);
  const s = ends(t => (t < 20 ? w : -w), 30, dt);
  const flipped = s.findIndex((v, i) => i * dt >= 20 && v === 'to') * dt;
  assert(Math.abs(flipped - (20 + sweepTime)) < 3 * dt,
    `reversal read at ${flipped.toFixed(2)}s, expected ${(20 + sweepTime).toFixed(2)}s ` +
    `(one ${(PIPE_AREA * PIPE_LENGTH).toFixed(3)}m³ pipe volume at rho=${rho.toFixed(0)})`);
});

test('a line seen for the first time takes its flow direction', () => {
  const tracker = new PipeContentsTracker();
  const reverse = fakeState(0, -10);
  tracker.update(reverse);
  assert(tracker.donorEnd(reverse.flowConnections[0]) === 'to', 'reverse-flowing line started wrong');
  const forward = fakeState(0, 10);
  assert(new PipeContentsTracker().donorEnd(forward.flowConnections[0]) === 'from',
    'untracked line ignored its flow direction');
});

test('a paused sim and a backwards seek hold the ledger', () => {
  const tracker = new PipeContentsTracker();
  tracker.update(fakeState(0, PIPE_MASS));        // starts full from 'a'
  tracker.update(fakeState(1, PIPE_MASS));
  const held = tracker.fromFraction(fakeState(1, 0).flowConnections[0]);
  tracker.update(fakeState(1, -PIPE_MASS * 100)); // paused: dt = 0
  assert(tracker.fromFraction(fakeState(1, 0).flowConnections[0]) === held, 'paused frame moved the ledger');
  tracker.update(fakeState(0.5, -PIPE_MASS * 100)); // scrubbed back: dt < 0
  assert(tracker.fromFraction(fakeState(1, 0).flowConnections[0]) === held, 'backwards seek moved the ledger');
});

test('the interface saturates at both pipe ends', () => {
  const tracker = new PipeContentsTracker();
  for (let t = 0; t <= 100; t += 1) tracker.update(fakeState(t, PIPE_MASS));
  const conn = fakeState(0, 0).flowConnections[0];
  assert(tracker.fromFraction(conn) === 1, 'interface ran past the far end');
  for (let t = 101; t <= 200; t += 1) tracker.update(fakeState(t, -PIPE_MASS));
  assert(tracker.fromFraction(conn) === 0, 'interface ran past the near end');
});

test('retired connection ids are dropped', () => {
  const tracker = new PipeContentsTracker();
  const two = fakeState(0, 1);
  const extra = { ...two.flowConnections[0], id: 'gone' } as FlowConnection;
  two.flowConnections.push(extra);
  tracker.update(two);
  tracker.update(fakeState(1, 1));
  assert(Number.isNaN(tracker.fromFraction(extra)), 'stale connection id survived a plant rebuild');
});

// ---------------------------------------------------------------------------
// Optional: the real preset the complaint came from
// ---------------------------------------------------------------------------

if (process.argv.includes('--preset')) {
  test('Xe-100 lines stop strobing between donor nodes', () => {
    const sim = buildSimFromFile('src/presets/xe100.json');
    const tracker = new PipeContentsTracker();
    const prevRaw = new Map<string, string>();
    const prevShown = new Map<string, string>();
    const rawFlips = new Map<string, number>();
    const shownFlips = new Map<string, number>();
    const settle = 20;
    const total = 60;

    run(sim, total, 0.02, (state: SimulationState) => {
      tracker.update(state);
      if (state.time < settle) return;
      for (const c of state.flowConnections) {
        const raw = c.massFlowRate >= 0 ? c.fromNodeId : c.toNodeId;
        const shown = tracker.donorEnd(c) === 'from' ? c.fromNodeId : c.toNodeId;
        if (prevRaw.get(c.id) !== undefined && prevRaw.get(c.id) !== raw)
          rawFlips.set(c.id, (rawFlips.get(c.id) ?? 0) + 1);
        if (prevShown.get(c.id) !== undefined && prevShown.get(c.id) !== shown)
          shownFlips.set(c.id, (shownFlips.get(c.id) ?? 0) + 1);
        prevRaw.set(c.id, raw);
        prevShown.set(c.id, shown);
      }
    });

    const window = total - settle;
    const worstRaw = [...rawFlips.entries()].sort((a, b) => b[1] - a[1]);
    console.log(`\n  donor changes per second over ${window}s:`);
    for (const [id, n] of worstRaw.slice(0, 5)) {
      console.log(`    raw ${(n / window).toFixed(2)}/s -> displayed ` +
        `${((shownFlips.get(id) ?? 0) / window).toFixed(2)}/s  ${id}`);
    }
    // Something has to strobe unfiltered for the filter to be under test here
    // (it used to be the stub up to the old layout's shut tube-leak valve)
    assert(worstRaw.length > 0 && worstRaw[0][1] / window > 5,
      'no line strobes unfiltered any more - retune this test');
    for (const [id, n] of shownFlips) {
      assert(n / window < 0.5, `${id} still changes donor ${(n / window).toFixed(2)} times/s`);
    }
  });
}

test('a drain with a trace of steam in it is a line full of water', () => {
  // A deep pool with a little boiling in it: its bottom nozzle draws a few
  // bubbles, and the pool as a whole is half steam by volume
  const T = 550, rhoL = saturatedLiquidDensity(T), rhoV = saturatedVaporDensity(T);
  const pool = {
    id: 'a', volume: 100, height: 10,
    fluid: {
      temperature: T, pressure: saturationPressure(T), phase: 'two-phase', internalEnergy: 0, gasVolume: 50,
      mass: 50 * (rhoL + rhoV), quality: rhoV / (rhoL + rhoV),
    },
    phaseTraffic: { boiling: 20, ends: [] },
  } as unknown as FlowNode;
  const line = (z: number) => lineFluid({
    ...fakeState(0, 50).flowConnections[0], fromElevation: z, hydraulicDiameter: 0.2,
  } as FlowConnection, pool, 'from');
  const drain = line(0.3), top = line(9.8);
  assert(drain.phase === 'two-phase' && drain.quality! > 0 && drain.quality! < 0.1 * pool.fluid.quality,
    `the drain's own quality, not the pool's ${pool.fluid.quality}: ${drain.quality}`);
  assert(top.phase === 'vapor', `steam off the top: ${top.phase}`);
});

test('a line off a once-through boiler tube shows the water at its nozzle, not the tube average', () => {
  const sim = buildSimFromFile('src/presets/xe100.json');
  run(sim, 1, 0.05);
  const flow = sim.state.flowConnections.find(c => c.id === 'flow-hx-1-val-msiv-1');
  assert(!!flow, 'the preset has no line from hx-1 to val-msiv-1 any more');
  const tube = sim.state.flowNodes.get(flow!.fromNodeId)!;
  const ev = tube.otsg!.lastEval!;

  const steam = lineFluid(flow!, tube, 'from');
  assert(steam.phase === 'vapor', `the steam line shows ${steam.phase}`);
  assert(Math.abs(steam.temperature - ev.TSteamOut) < 5,
    `the steam line shows ${steam.temperature.toFixed(1)} K, the tube offers ${ev.TSteamOut.toFixed(1)} K`);
  assert(steam.temperature > ev.TSat + 50, `no superheat: ${steam.temperature.toFixed(1)} K, saturation ${ev.TSat.toFixed(1)} K`);

  // The same tube through a nozzle at its foot, and one in the boiling length
  const at = (fraction: number) => lineFluid(
    { ...flow!, fromElevation: fraction * tube.height!, fromOpeningHeight: 0 }, tube, 'from');
  const feed = at(0);
  assert(feed.phase === 'liquid' && feed.temperature < ev.TSat - 20,
    `the foot of the tube shows ${feed.phase} at ${feed.temperature.toFixed(1)} K, saturation ${ev.TSat.toFixed(1)} K`);
  const boiling = at(ev.lengthFracs[0] + ev.lengthFracs[1] / 2);
  assert(boiling.phase === 'two-phase' && Math.abs(boiling.temperature - ev.TSat) < 1,
    `the boiling length shows ${boiling.phase} at ${boiling.temperature.toFixed(1)} K`);
});

test('steam pulled down a condenser outlet shows in its line', () => {
  const sim = buildSimFromFile('src/presets/pwr.json');
  run(sim, 1, 0.05);
  const isCondenser = (id: string) => /^condenser/.test(id) && sim.state.flowNodes.get(id)!.fluid.phase === 'two-phase';
  const line = sim.state.flowConnections.find(c => isCondenser(c.fromNodeId) && c.fromElevation !== undefined
    && c.fromElevation < 0.5);
  assert(!!line, 'the preset has no drain off a two-phase condenser any more');
  const cond = sim.state.flowNodes.get(line!.fromNodeId)!;
  const at = (kgPerS: number) => {
    const flow = { ...line!, massFlowRate: kgPerS };
    return { fluid: lineFluid(flow, cond, 'from'), draw: drawAtEnd(cond, flow, true, kgPerS) };
  };
  const trickle = at(1), torrent = at(5000);
  assert(trickle.fluid.phase === 'liquid', `a trickle shows ${trickle.fluid.phase}`);
  assert(torrent.fluid.phase === 'two-phase', `5000 kg/s shows ${torrent.fluid.phase}`);
  const q = torrent.fluid.quality!;
  assert(q > 0 && Math.abs(q - torrent.draw.wVapor) <= 0.05 * torrent.draw.wVapor + 1e-12,
    `the line shows quality ${q}, the draw carries ${torrent.draw.wVapor}`);
  assert(getFluidColor(trickle.fluid) !== getFluidColor(torrent.fluid), 'the steam does not show in the colour');
});

report('pipe contents tracker tests');
