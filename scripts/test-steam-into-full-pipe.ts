/**
 * Steam entering a pipe that is full of water, on steps of the length the
 * simulator normally takes. The pressure of a full pipe answers the heat the
 * steam brings within the step, so the flow solve has to count it there
 * (PressureSolver, hArrive), and count it as steam even when its first pass had
 * the line running the other way (repickDonors).
 *
 * The plant is a cold water tank and a hot steam tank joined in a loop by two
 * pipes. Steam pushes into one of them and heats it.
 *
 *   npx tsx scripts/test-steam-into-full-pipe.ts   (also part of `npm test`)
 */
import { test, assert, report, buildSim } from './lib/sim-harness';
import type { PressureSolver } from '../src/simulation/operators/pressure-solver';
import type { SimulationState } from '../src/simulation';
import type { Connection, PlantComponent } from '../src/types';

const WATER = { temperature: 327.7, pressure: 23.41e5, phase: 'liquid', quality: 0, flowRate: 0 };
const STEAM = { temperature: 726.0, pressure: 22.91e5, phase: 'vapor', quality: 1, flowRate: 0 };

const part = (id: string, rest: object, ports: string[]): [string, PlantComponent] => [id, {
  id, label: id, rotation: 0, position: { x: 0, y: 0 }, ...rest,
  ports: ports.map(p => ({ id: `${id}-${p}`, position: { x: 0, y: 0 }, direction: 'both' })),
} as unknown as PlantComponent];

const line = (from: string, to: string, fromElevation: number, toElevation: number): Connection => ({
  fromComponentId: from.split('-')[0], fromPortId: from, toComponentId: to.split('-')[0], toPortId: to,
  fromElevation, toElevation,
} as unknown as Connection);

function plant(): { components: Array<[string, PlantComponent]>; connections: Connection[] } {
  return {
    components: [
      part('water', { type: 'tank', elevation: 16.21, width: 0.4522, height: 12.3, wallThickness: 0.1, fillLevel: 1, pressureRating: 400, fluid: WATER }, ['p']),
      part('steam', { type: 'tank', elevation: 16.79, width: 7.76, height: 6.52, wallThickness: 0.1, fillLevel: 0, pressureRating: 400, fluid: STEAM }, ['p']),
      part('supply', { type: 'pipe', elevation: 4.1, diameter: 0.1075, length: 12.21, thickness: 0.02, pressureRating: 300, fluid: STEAM }, ['in', 'out']),
      part('full', { type: 'pipe', elevation: 6.23, diameter: 0.129, length: 3.54, thickness: 0.02, pressureRating: 300, fluid: WATER }, ['in', 'out']),
    ],
    connections: [
      line('water-p', 'supply-in', 12.3, 0), line('supply-out', 'steam-p', 0, 3.26),
      line('steam-p', 'full-in', 0.39, 0), line('full-out', 'water-p', 0, 4.47),
    ],
  };
}

for (const dt of [0.02, 0.05]) {
  test(`steam into a full pipe at ${dt * 1000} ms steps: its pressure stays the tank's, and goes where the solve says`, () => {
    const { components, connections } = plant();
    // Every step is dt long: the error control would otherwise hide a solve
    // that mispredicts by making the steps short
    const sim = buildSim(components, connections, { minDt: 1e-7, relTol: 1e9, closureTol: 1e9, maxDt: dt });
    const solver = sim.solver as unknown as {
      pressureSolver: PressureSolver; onSubstepComplete: (s: SimulationState) => void;
    };
    let before = NaN, low = Infinity, high = -Infinity, missed = 0, steps = 0;
    solver.onSubstepComplete = s => {
      const p = s.flowNodes.get('full')!.fluid.pressure;
      if (s.time > 0.75) {
        low = Math.min(low, p); high = Math.max(high, p); steps++;
        missed = Math.max(missed, Math.abs(p - before - solver.pressureSolver.lastPredictedDP.get('full')!));
      }
      before = p;
    };
    const end = sim.solver.advance(sim.state, 1.75).state;
    const pipe = end.flowNodes.get('full')!.fluid;
    const steamLine = end.flowConnections.find(c => c.fromNodeId === 'steam')!;
    console.log(`      ${steps} steps, ${(low / 1e5).toFixed(2)}-${(high / 1e5).toFixed(2)} bar, worst miss ${(missed / 1e5).toFixed(2)} bar; ` +
      `pipe ${pipe.phase} at ${(pipe.temperature - 273.15).toFixed(0)} C, ${steamLine.massFlowRate.toFixed(1)} kg/s of steam in`);
    assert(pipe.phase === 'liquid' && steamLine.massFlowRate > 1, 'the pipe is not a full one with steam entering it');
    const tank = end.flowNodes.get('steam')!.fluid.pressure;
    assert(Math.abs(low - tank) < 2e5 && Math.abs(high - tank) < 2e5, `${low / 1e5}-${high / 1e5} bar beside a tank at ${tank / 1e5} bar`);
    // (1.2-2.2 bar at 50 ms, by a tenth of a kelvin in the steam; 10-230 with the heat a step late)
    assert(missed < 3e5, `a step ended ${missed / 1e5} bar from where the solve put it`);
  });
}

report('Steam into a full pipe');
