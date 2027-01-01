/**
 * The steel round a core of rods, cut into sections one above the other: the
 * barrel, and the vessel outside it. Beside the core it is heated by the rods;
 * over the core it stands in hot gas and below it perhaps in water, and the
 * hottest of it lets go first. (In one piece the whole height took one
 * temperature, and a hole opened anywhere on it.)
 *
 * A wall is built and wired up in one piece (factory.ts) and divided here
 * afterwards, with everything that touches it. The section beside the middle of
 * the core keeps the wall's own ids; the others add `-s1`, `-s2`... from the
 * bottom.
 *
 * Left out: the gas in the core and in the vessel is at one temperature each
 * (the steel over the core really stands in hotter gas than that beside it), and
 * the vessel's closure flange and nozzle rings. A core of pebbles is not cut up:
 * its barrel takes its heat from the reflector, all the way up.
 */
import type { ConvectionConnection, FlowNode, SimulationState, ThermalConnection, ThermalNode } from './types';

/** Beside the core; what stands over it is cut into lengths of about OVER_CORE m. */
const BESIDE_CORE = 3;
const OVER_CORE = 3;
/** A sliver of wall thinner than this goes in with its neighbour (m). */
const SLIVER = 0.05;

export interface WallCuts {
  /** Heights, m above the wall's foot, from 0 to its top. */
  at: number[];
  /** The section beside the middle of the core, which keeps the wall's ids. */
  main: number;
}

/** Where to cut a wall beside a core that stands from `bottom` to `top` m above its foot. */
export function wallCuts(height: number, bottom: number, top: number): WallCuts {
  const lo = Math.max(0, bottom), hi = Math.min(height, top);
  if (!(hi > lo)) throw new Error(`[WallSections] a wall ${height} m high does not reach the core beside it, ${bottom} to ${top} m up.`);
  const cuts = lo > SLIVER ? [0, lo] : [0], main = cuts.length - 1 + (BESIDE_CORE - 1) / 2;
  for (let k = 1; k < BESIDE_CORE; k++) cuts.push(lo + (hi - lo) * k / BESIDE_CORE);
  const over = height - hi;
  if (over <= SLIVER) return { at: [...cuts, height], main };
  const pieces = Math.max(1, Math.round(over / OVER_CORE));
  for (let k = 0; k <= pieces; k++) cuts.push(hi + over * k / pieces);
  return { at: cuts, main };
}

/**
 * Cut a wall, and return the wetted slice of each section, bottom first. `base` is its foot (absolute, m), `cap` the area it has
 * besides its upright part (a vessel's closure), which goes with the top
 * section. `spans` says from where to where (absolute, m) each connection that
 * is not part of the wall itself faces it; the new ones get theirs added.
 *
 * `levels` is what stands against the wall's wetted face, bottom first, each
 * with the absolute heights it spans: the coolant nodes of a nodalized core,
 * or - where the core has a baffle - the gas below the bed, the gap behind the
 * plates and the plenum over it, which is what a barrel is really washed by.
 * What the wall gave the first of them it gives each where it stands, and the
 * bottom and top ones take in the wall beyond their own ends. A face with a
 * `diameter` of its own convects at that instead of the wall's (a thin annulus
 * is nothing like a free vertical surface).
 */
export interface WallFace {
  node: FlowNode;
  /** Absolute m. */
  bottom: number;
  top: number;
  /** m - what the convection correlations should take as the passage, if not the wall's own. */
  diameter?: number;
}

export function divideWall(
  state: SimulationState, wallId: string, base: number, { at: cuts, main }: WallCuts, cap: number,
  spans: Map<string, [number, number]>, levels: WallFace[] = [],
): Array<{ nodeId: string; bottom: number; top: number }> {
  const slices: ThermalNode[] = [];
  for (let n = state.thermalNodes.get(wallId); n; n = state.thermalNodes.get(`${wallId}-${slices.length + 1}`)) slices.push(n);
  if (slices.length === 0) throw new Error(`[WallSections] there is no wall '${wallId}' to divide.`);
  const height = cuts[cuts.length - 1], count = cuts.length - 1;
  const area = slices[0].surfaceArea, upright = area - cap;
  const share = (i: number): number => (upright * (cuts[i + 1] - cuts[i]) / height + (i === count - 1 ? cap : 0)) / area;
  const overlap = (i: number, [lo, hi]: [number, number]): [number, number] =>
    [Math.max(lo, base + cuts[i]), Math.min(hi, base + cuts[i + 1])];

  const suffix = (i: number): string => i === main ? '' : `-s${i + 1}`;
  const nodeId = (i: number, slice: number): string => `${wallId}${suffix(i)}${slice > 0 ? `-${slice + 1}` : ''}`;
  const sliceOf = new Map(slices.map((n, k) => [n.id, k]));

  slices.forEach((n, k) => {
    for (let i = 0; i < count; i++) {
      const s = share(i);
      state.thermalNodes.set(nodeId(i, k), {
        ...n, id: nodeId(i, k), label: `${n.label}, ${cuts[i].toFixed(1)}-${cuts[i + 1].toFixed(1)} m`,
        mass: n.mass * s, surfaceArea: n.surfaceArea * s,
      });
    }
  });

  const thermal: ThermalConnection[] = [];
  for (const c of state.thermalConnections) {
    const a = sliceOf.get(c.fromNodeId), b = sliceOf.get(c.toNodeId);
    if (a === undefined && b === undefined) { thermal.push(c); continue; }
    if (a !== undefined && b !== undefined) {
      for (let i = 0; i < count; i++) {
        thermal.push({ ...c, id: c.id + suffix(i), fromNodeId: nodeId(i, a), toNodeId: nodeId(i, b), conductance: c.conductance * share(i) });
      }
      continue;
    }
    const span = spans.get(c.id);
    if (!span) throw new Error(`[WallSections] '${c.id}' meets '${wallId}', and nothing says at what height.`);
    if (c.packedBed || c.rodConduction || c.rodAxial || c.layers || c.enclosure || c.graphiteConduction) {
      throw new Error(`[WallSections] '${c.id}' meets '${wallId}' by a path that cannot be shared out between its sections.`);
    }
    const parts = cuts.slice(1).map((_, i) => overlap(i, span)), met = parts.reduce((sum, [lo, hi]) => sum + Math.max(0, hi - lo), 0);
    if (!(met > 0)) throw new Error(`[WallSections] '${c.id}' faces ${span[0]} to ${span[1]} m, where '${wallId}' is not.`);
    parts.forEach(([lo, hi], i) => {
      if (!(hi > lo)) return;
      const f = (hi - lo) / met, id = c.id + suffix(i);
      thermal.push({
        ...c, id, conductance: c.conductance * f,
        ...(c.radiationCoeff !== undefined ? { radiationCoeff: c.radiationCoeff * f } : {}),
        ...(c.throughGas ? { throughGas: { ...c.throughGas, bottom: c.throughGas.bottom + lo - span[0], height: hi - lo } } : {}),
        ...(a !== undefined ? { fromNodeId: nodeId(i, a) } : { toNodeId: nodeId(i, b!) }),
      });
      spans.set(id, [lo, hi]);
    });
  }
  // Up and down the steel, from the middle of one section to the middle of the next
  slices.forEach((n, k) => {
    for (let i = 1; i < count; i++) {
      const crossSection = upright / height * n.characteristicLength;
      thermal.push({
        id: `conduction-${nodeId(i - 1, k)}-up`, fromNodeId: nodeId(i - 1, k), toNodeId: nodeId(i, k),
        conductance: n.thermalConductivity * crossSection / ((cuts[i + 1] - cuts[i - 1]) / 2),
      });
    }
  });
  state.thermalConnections = thermal;

  const convection: ConvectionConnection[] = [];
  for (const c of state.convectionConnections) {
    const slice = sliceOf.get(c.thermalNodeId);
    if (slice === undefined) { convection.push(c); continue; }
    const fluid = state.flowNodes.get(c.flowNodeId);
    // (the open air gets its node later)
    if (!fluid && c.flowNodeId !== 'atmosphere') throw new Error(`[WallSections] '${c.id}' is wetted by '${c.flowNodeId}', which does not exist.`);
    if (levels.length > 0 && fluid === levels[0].node) {
      for (let i = 0; i < count; i++) {
        levels.forEach((face, a) => {
          // (the bottom and the top one take in what the wall has beyond them)
          const lo = Math.max(base + cuts[i], a === 0 ? -Infinity : face.bottom);
          const hi = Math.min(base + cuts[i + 1], a === levels.length - 1 ? Infinity : face.top);
          if (!(hi > lo)) return;
          convection.push({
            ...c, id: c.id + suffix(i) + (a === 0 ? '' : `-z${a + 1}`), thermalNodeId: nodeId(i, slice), flowNodeId: face.node.id,
            surfaceArea: c.surfaceArea * share(i) * (hi - lo) / (cuts[i + 1] - cuts[i]),
            ...(face.diameter !== undefined ? {
              characteristicDiameter: face.diameter, flowHydraulicDiameter: face.diameter,
              flowPassageArea: face.node.flowArea,
            } : {}),
            tubeBottomElevation: lo - face.node.elevation, tubeHeight: hi - lo,
          });
        });
      }
      continue;
    }
    for (let i = 0; i < count; i++) {
      // A closure stands over the wall, and is out of the water until that is over it
      const top = i === count - 1 && c.tubeHeight !== undefined ? c.tubeHeight : cuts[i + 1];
      convection.push({
        ...c, id: c.id + suffix(i), thermalNodeId: nodeId(i, slice), surfaceArea: c.surfaceArea * share(i),
        ...(!fluid || fluid.isBoundary ? {} : { tubeBottomElevation: base + cuts[i] - fluid.elevation, tubeHeight: top - cuts[i] }),
      });
    }
  }
  state.convectionConnections = convection;
  return cuts.slice(1).map((top, i) => ({ nodeId: nodeId(i, 0), bottom: cuts[i], top }));
}

/**
 * A run saved while this plant's walls were still in one piece, put into a fresh
 * build that has them in sections: each section takes the whole wall's
 * temperature, and its creep.
 */
export function adoptUndividedWalls(fresh: SimulationState, saved: SimulationState): void {
  for (const [id, wall] of fresh.burstStates ?? []) {
    const old = saved.burstStates?.get(id), sections = wall.wallSections;
    if (!old || !sections || old.wallSections) continue;
    for (let k = 1, slice = ''; ; slice = `-${++k}`) {
      const whole = saved.thermalNodes.get(`${wall.componentId}-wall${slice}`);
      if (!whole) break;
      saved.thermalNodes.delete(whole.id);
      for (const s of sections) {
        const part = fresh.thermalNodes.get(s.nodeId + slice);
        if (part) saved.thermalNodes.set(part.id, { ...part, temperature: whole.temperature });
      }
    }
    old.wallSections = sections.map(s => ({ ...s, creepDamage: old.creepDamage }));
  }
}

/**
 * m2 - how much area at the rods' temperature to the fourth power a bundle
 * radiates to the wall round it as. Its outermost rods do that, `surface` m2;
 * but the heat of the rest has first to get out to them, from row to row, each a
 * pitch from the next and of emissivity e:
 *
 *   q = sigma p / (2/e - 1) dT^4/dr
 *
 * and for heat made evenly over a round bundle of height H, from its mean
 * temperature to its rim, that is 8 pi H p / (2/e - 1) of such area. Both go as
 * T^4, so they are simply in series. The bundle's own share is nearly all of the
 * resistance: a core of 38,000 rods radiates like 0.8 m2, not like the 36 m2 it
 * has round it.
 */
export function bundleRadiatingArea(height: number, pitch: number, emissivity: number, surface: number): number {
  return 1 / (1 / surface + (2 / emissivity - 1) / (8 * Math.PI * height * pitch));
}
