/**
 * A relief valve or PORV with `sticksOpen`: shut until it first lifts, then
 * open whatever the pressure, its switch or its power supply do. Only another
 * valve in its line stops the flow. Three Mile Island's PORV.
 *
 *   npx tsx scripts/test-stuck-relief.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSimFromFile } from './lib/sim-harness';
import { ControlSystemOperator } from '../src/simulation';

const VALVE = 'val-prel-1';

/** One relief valve set to 100 bar on a node whose pressure the test sets. */
function rig(sticksOpen: boolean) {
  let s = buildSimFromFile('src/presets/xe100-sgtr.json').state;
  s.components.controllers = new Map();
  const valve = s.components.valves.get(VALVE)!;
  s.components.valves = new Map([[VALVE, valve]]);
  valve.relief = { ...valve.relief!, setpoint: 100e5, blowdown: 0.05, controlMode: 'auto', sticksOpen };
  const op = new ControlSystemOperator();
  const at = (bar: number): number => {
    for (let i = 0; i < 5; i++) {
      op.beginStep(s, 1);
      s.flowNodes.get(valve.relief!.senseNodeId)!.fluid.pressure = bar * 1e5;
      s = op.applyConstraints(s, 1);
    }
    return s.components.valves.get(VALVE)!.position;
  };
  return { at, valve: () => s.components.valves.get(VALVE)!, next: () => op.nextEvent(s).dt };
}

await test('a sound one lifts and reseats', () => {
  const { at } = rig(false);
  assert(at(90) === 0, 'shut below its setpoint');
  assert(at(101) === 1, 'open above it');
  assert(at(90) === 0, 'and shut again');
});

await test('one that sticks is shut until it lifts, and then stays open', () => {
  const { at, valve, next } = rig(true);
  assert(at(90) === 0, 'shut below its setpoint');
  assert(at(101) === 1, 'open above it');
  assert(at(20) === 1, 'still open at 20 bar');
  assert(next() === Infinity, `nothing more will happen to it, but something is due in ${next()} s`);
  valve().relief!.controlMode = 'closed';
  assert(at(20) === 1, 'its switch does not shut it');
  valve().relief!.controlMode = 'auto';
  valve().powered = false;
  assert(at(20) === 1, 'nor does losing its power');
});

report('Relief valve that sticks open');
