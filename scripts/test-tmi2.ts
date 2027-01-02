/**
 * TMI-2 preset: the first five minutes of 28 March 1979, against NSAC-1.
 *
 * The times and pressures are those the plant's own recorders gave (docs/tmi2.md),
 * so this is as much a check of the physics as of the preset. What came after, the
 * hours in which the core boiled dry, takes too long to run here.
 *
 * Run: npx tsx scripts/test-tmi2.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { test, assert, assertBetween, report, buildSimFromPlantJson, run, flowRate } from './lib/sim-harness';
import { nodeLiquidLevel } from '../src/simulation';

const PRESET = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'presets', 'tmi2.json');
/** When in the preset the feed pumps trip: 04:00:37. */
const T0 = 60;

test('TMI-2: pressure, relief valve, boilers and pressurizer through the first five minutes', () => {
  const sim = buildSimFromPlantJson(JSON.parse(fs.readFileSync(PRESET, 'utf8')));
  const psig = (): number => sim.state.flowNodes.get('pipe-riser-1')!.fluid.pressure / 6894.76 - 14.7;
  const level = (): number => nodeLiquidLevel(sim.state.flowNodes.get('pzr-1')!);
  const boilers = (): number => ['sg-1', 'hx-1-shell', 'sep-1'].reduce((m, id) => m + sim.state.flowNodes.get(id)!.fluid.mass, 0) / 1e3;
  run(sim, T0 - 2, 1);
  assertBetween(psig(), 2100, 2200, 'pressure before the trip, psig');
  const normal = level(), full = boilers();

  let lifted = 0, peak = 0, scrammed = 0;
  for (let t = T0 - 1; t <= T0 + 30; t++) {
    run(sim, 1, 1);
    peak = Math.max(peak, psig());
    if (!lifted && flowRate(sim.state, 'val-porv-1', 'rcdt-1') > 1) lifted = t - T0;
    if (!scrammed && sim.state.neutronics.scrammed) scrammed = t - T0;
  }
  assertBetween(lifted, 1, 8, 'PORV lifts, s after the trip (3)');
  assertBetween(scrammed, 6, 11, 'reactor trips, s after the trip (8)');
  assertBetween(peak, 2300, 2500, 'highest pressure, psig (2365 by the chart)');

  run(sim, 75, 1);
  // Long below where it should have shut, and passing what the real one did
  assert(psig() < 2000, `pressure is ${psig().toFixed(0)} psig at 1:45`);
  assertBetween(flowRate(sim.state, 'val-porv-1', 'rcdt-1'), 8, 14, 'PORV stuck open, kg/s');
  assert(boilers() < 0.35 * full, `boiler A holds ${boilers().toFixed(1)} t of ${full.toFixed(1)} at 1:45, when the plant's were dry`);
  const lowest = level();

  run(sim, 165, 1);
  // What misled the operators: the level rises while the coolant is being lost
  assert(level() > lowest + 1 && level() > normal, `pressurizer level ${level().toFixed(1)} m at 4:30, from ${lowest.toFixed(1)} at 1:45`);
  assertBetween(psig(), 1200, 1650, 'pressure at 4:30, psig');
});

report('TMI-2');
