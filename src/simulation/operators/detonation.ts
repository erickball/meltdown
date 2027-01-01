/**
 * Saying when a flame would turn into a detonation. Only that: the blast is not
 * simulated, and the gas goes on burning as the flame it was.
 *
 * The rule is what was found in the FLAME channel (NUREG/CR-5275, section 7): it
 * happened once the flame had reached the speed of sound in the burnt gas, if the
 * gap it ran through was more than about three detonation cells wide.
 *
 *  THE SPEED. flame-acceleration.ts has a flame's own pace and the burnt gas's sound in
 *  series, so a flame is choked where its own pace is the speed of sound, which
 *  comes out as half of it: 340-510 m/s from 12 to 30% hydrogen. The channel's flames that
 *  detonated were measured at 370 to 930 m/s, the fastest that did not at 540.
 *
 *  THE CELL is how coarse a detonation in the mixture is, and so how much room it
 *  needs: 15 mm in hydrogen and air just enough for each other, 320 mm at 15%
 *  hydrogen. In air from the report's Table B.1. What is neither hydrogen nor oxygen
 *  with the nitrogen of its air makes it exp(10 x) times as wide, x being its share. That puts the
 *  report's own measurements with steam at 100 C (Figure B.1: 10, 20 and 30% of it,
 *  from 0.6 of the hydrogen the oxygen could burn to all of it) within a factor of two.
 *
 *  THE GAP is 4 x volume / surface, as for the eddies.
 *
 * LEFT OUT: that nitrogen does less than steam; that carbon monoxide is fuel as well;
 * and that hot lean gas has finer cells than cold (a third to a fifth as wide at 500 K,
 * NUREG/CR-6213), so this is slow to warn of that.
 */
import type { FlowNode, SimulationState } from '../types';
import type { ConstraintOperator } from '../rk45-solver';
import { totalMoles, type GasComposition } from '../gas-properties';
import { cloneSimulationState } from '../solver';
import { surfacesByNode, type HydrogenCombustionRateOperator } from './combustion';
import { choked } from './flame-acceleration';

/** Hydrogen over what the oxygen could burn, and the cell's width in mm, in air at 20 C and 1 atm. */
const CELLS: ReadonlyArray<readonly [number, number]> = [
  [0.37, 1200], [0.42, 320], [0.63, 40], [0.75, 20], [1, 15], [1.5, 20], [2.2, 40], [4.1, 320], [5.6, 1200],
];
/** Per mole fraction of steam or other ballast, on the logarithm of the width. */
const BALLAST = 10;
/** Cells there must be room for. */
const CELLS_NEEDED = 3;

/** m: the width of a detonation's cells in this gas; past the ends of the table, as its last stretch goes on. */
export function detonationCellWidth(ncg: GasComposition, steamMoles: number): number {
  const all = totalMoles(ncg) + steamMoles;
  if (!(ncg.H2 > 0 && ncg.O2 > 0)) return Infinity;
  const x = Math.log(ncg.H2 / (2 * ncg.O2));
  let i = 1;
  while (i < CELLS.length - 1 && x > Math.log(CELLS[i][0])) i++;
  const [[a, wa], [b, wb]] = [CELLS[i - 1], CELLS[i]];
  const inAir = Math.log(wa) + (x - Math.log(a)) * Math.log(wb / wa) / Math.log(b / a);
  const ballast = 1 - (ncg.H2 + ncg.O2 / 0.21) / all;
  return 1e-3 * Math.exp(inAir + BALLAST * ballast);
}

/** Whether a flame at `speed` in a gap of `gap` m goes over to a detonation. */
export function detonates(flame: { speed: number; burntSoundSpeed: number }, gap: number, cell: number): boolean {
  return choked(flame) && gap > CELLS_NEEDED * cell;
}

/**
 * Says so, once for each burn of a node.
 *
 * A node burns as one mixture, burnt and unburnt together, and is thinned within
 * milliseconds of catching fire. A front runs into gas as it was before, so that is the gas
 * judged: each node keeps what its gas would do for as long as it is not alight.
 */
export class DetonationWatchOperator implements ConstraintOperator {
  name = 'DetonationWatch';
  postAcceptOnly = true;
  constructor(private readonly combustion: HydrogenCombustionRateOperator) {}

  applyConstraints(state: SimulationState): SimulationState {
    const surfaces = surfacesByNode(state);
    const changed: Array<{ id: string; now: FlowNode['detonation']; message?: string }> = [];
    for (const [id, node] of state.flowNodes) {
      if (node.isBoundary) continue;
      const flame = this.combustion.flameOf(state, node, surfaces.get(id) ?? []), was = node.detonation;
      const would = flame && detonates(flame, 4 / flame.areaPerVolume, detonationCellWidth(flame.gas, flame.steamMoles))
        ? { speed: flame.speed, hydrogen: flame.gas.H2 / (totalMoles(flame.gas) + flame.steamMoles), said: was?.said ?? false }
        : undefined;
      if (flame?.alight) {
        const it = was ?? would;
        if (!it || it.said) continue;
        changed.push({
          id, now: { ...it, said: true },
          message: `DETONATION: ${node.label}. At ${it.speed.toFixed(0)} m/s in ${(100 * it.hydrogen).toFixed(0)}% hydrogen the flame is fast enough ` +
            `to become one. The blast is not simulated: real damage would be worse than what you see.`,
        });
      } else if (would || was) changed.push({ id, now: would });
    }
    if (changed.length === 0) return state;
    const next = cloneSimulationState(state);
    for (const { id, now, message } of changed) {
      next.flowNodes.get(id)!.detonation = now;
      if (message !== undefined) (next.pendingEvents ??= []).push({ type: 'detonation', message, data: { nodeId: id } });
    }
    return next;
  }
}
