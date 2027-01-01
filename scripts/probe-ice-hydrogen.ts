/**
 * Hydrogen in the ice-condenser preset's containment: the building, bed and
 * fans alone, fed steam and hydrogen in the lower room and lit when asked.
 * Where the table in docs/ice-condenser.md comes from.
 *
 *   npx tsx scripts/probe-ice-hydrogen.ts [--fans] [--light 1500] [--in bed|low|up|all] [--end 1600] [--h2 500]
 *
 * 20 kg/s of steam throughout; the hydrogen goes in from 300 s to 1500 s.
 * Columns are the lower room, the two levels of ice, and the upper room.
 */
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { buildSimFromPlantJson, nodePressure, run } from './lib/sim-harness';
import { ICE_LEVELS, iceLevelNodeId, iceNodeId } from '../src/simulation/operators/ice-bed';
import { totalMoles } from '../src/simulation/gas-properties';
import type { ConvectionConnection, FlowNode, ThermalNode } from '../src/simulation/types';
import type { Connection } from '../src/types';

const arg = (name: string, otherwise: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? otherwise : process.argv[i + 1];
};
const FANS = process.argv.includes('--fans'), LIGHT = Number(arg('light', 'Infinity')), END = Number(arg('end', '1600'));
const H2 = Number(arg('h2', '500')), STEAM = 20, FROM = 300, TO = 1500, DT = 0.2;
const MOLAR = 2.016e-3;

const plant = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../src/presets/ice-condenser.json', import.meta.url)), 'utf-8'));
const keep = new Set(['bui-1', 'ice-1', 'fan-1', 'fan-2']);
plant.components = plant.components.filter(([id]: [string]) => keep.has(id));
plant.connections = plant.connections.filter((c: Connection) => keep.has(c.fromComponentId) && keep.has(c.toComponentId));
const sim = buildSimFromPlantJson(plant);
for (const f of ['fan-1', 'fan-2']) sim.state.components.pumps.get(f)!.running = FANS;

const low = 'bui-1-r1', up = 'bui-1-r2';
const bed = Array.from({ length: ICE_LEVELS }, (_, k) => iceLevelNodeId('ice-1', k));
const rooms = [low, ...bed, up];
const lightIn: Record<string, string[]> = { low: [low], bed, up: [up], all: rooms };

const contents = (n: FlowNode): string => {
  const g = n.fluid.ncg!, steam = n.fluid.mass * (n.fluid.phase === 'vapor' ? 1 : n.fluid.quality ?? 0) / 0.018;
  const pct = (x: number): string => (100 * x / (totalMoles(g) + steam)).toFixed(1);
  return `H2 ${pct(g.H2)} O2 ${pct(g.O2)} steam ${pct(steam)}% ${(n.fluid.temperature - 273.15).toFixed(0)}C`;
};
const detonated = new Set<string>();
let peak = 0, bedPeak = 0, next = 0, lit = false;
while (sim.state.time < END - 1e-6) {
  const s = sim.state, lower = s.flowNodes.get(low)!;
  lower.fluid.mass += STEAM * DT;
  lower.fluid.internalEnergy += STEAM * DT * 2.7e6;
  if (s.time >= FROM && s.time < TO) {
    const mol = H2 / (TO - FROM) * DT / MOLAR;
    lower.fluid.ncg!.H2 += mol;
    lower.fluid.internalEnergy += mol * 29 * 400;
  }
  if (!lit && s.time >= LIGHT) {
    lit = true;
    console.log(`lit at ${s.time.toFixed(0)} s`);
    for (const room of lightIn[arg('in', 'all')]) {
      // A glow plug: 0.01 m2 too massive to cool
      s.thermalNodes.set(`glow-${room}`, {
        id: `glow-${room}`, label: 'Glow plug', temperature: 1200, mass: 1e6, specificHeat: 500, thermalConductivity: 20,
        characteristicLength: 0.01, surfaceArea: 0.01, heatGeneration: 0, maxTemperature: 3000,
      } as ThermalNode);
      s.convectionConnections.push({
        id: `glow-gas-${room}`, thermalNodeId: `glow-${room}`, flowNodeId: room, surfaceArea: 0.01, characteristicDiameter: 0.01,
      } as ConvectionConnection);
    }
  }
  // A burn is over in hundredths of a second, and the bed's peak in less
  const fine = lit && s.time < LIGHT + 2 ? 40 : 1;
  for (let i = 0; i < fine; i++) {
    run(sim, DT / fine, DT / fine);
    peak = Math.max(peak, nodePressure(sim.state, low), nodePressure(sim.state, up));
    bedPeak = Math.max(bedPeak, ...bed.map(id => nodePressure(sim.state, id)));
  }
  const now = sim.state;
  for (const room of rooms) {
    const d = now.flowNodes.get(room)!.detonation;
    if (d?.said && !detonated.has(room)) { detonated.add(room); console.log(`${room} would have detonated: ${d.speed.toFixed(0)} m/s in ${(100 * d.hydrogen).toFixed(0)}% hydrogen`); }
  }
  if (now.time >= next) {
    next = now.time + (lit && now.time < LIGHT + 60 ? 5 : 100);
    const ice = Array.from({ length: ICE_LEVELS }, (_, k) => now.thermalNodes.get(iceNodeId('ice-1', k))!.mass).reduce((a, b) => a + b);
    const h2 = [...now.flowNodes.values()].reduce((m, n) => m + (n.isBoundary ? 0 : (n.fluid.ncg?.H2 ?? 0) * MOLAR), 0);
    const burst = [...(now.burstStates ?? [])].filter(([, b]) => b.isBurst).map(([id]) => id).join();
    console.log(`t=${now.time.toFixed(0)} ${(nodePressure(now, low) / 1e5).toFixed(2)}/${(nodePressure(now, up) / 1e5).toFixed(2)} bar, highest ${(peak / 1e5).toFixed(2)} (bed ${(bedPeak / 1e5).toFixed(2)}) | ` +
      `${rooms.map(r => contents(now.flowNodes.get(r)!)).join(' | ')} | ${(ice / 1e3).toFixed(0)} t ice, ${h2.toFixed(0)} kg H2${burst && `, burst: ${burst}`}`);
  }
}
