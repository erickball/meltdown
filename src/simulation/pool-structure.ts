/**
 * The concrete round the space over a spent-fuel rack: the pool's walls from
 * the top of the fuel to the rim, and the cover over it. They take up what the
 * rack radiates (operators/pool-enclosure.ts), and steam condenses on them
 * while they are colder than it.
 *
 * Both are cut into layers, thin at the face, as every thick wall is
 * (wallSegmentThicknesses). Behind the walls is the ground, or concrete too
 * thick for the heat to cross in the hours a pool accident takes: nothing
 * leaves there. The cover gives its heat to the air over it.
 *
 * Concrete that reaches 1500 K takes up its heat of decomposition and melting
 * and stays where it is. Its gases, and slag dripping on the fuel, are left out.
 *
 * The cover holds itself up by the steel near its underside, and falls in when
 * that is too hot to (poolCoverFace, dropPoolCover).
 */
import type { BurstState, PoolEnclosure, SimulationState, ThermalNode } from './types';
import { buildingWallDensity, floorSlabStrength } from './wall-sizing';
import { SOLID_DENSITY, solidNodeProperties, wallSegmentThicknesses } from './solid-properties';
import { poolCoverId, poolWallId } from './rack-sections';
import { CONCRETE_ABLATION_T, CONCRETE_DECOMPOSITION_ENTHALPY } from './operators/mcci';
import { solidHeatContent } from './operators/rate-operators';

/** Bare concrete, sooty or wet. */
const CONCRETE_EMISSIVITY = 0.9;

/** Steel in the cover, by volume: a quarter of a percent each way near each face, a light slab's. */
const COVER_STEEL = 0.01;

/** Pieces with the slab's whole area, thrown down anyhow, hide this much of what they land on. */
const RUBBLE_HIDES = 1 - Math.exp(-1);

export interface PoolStructureSpec {
  poolId: string;
  label: string;
  side: number;
  depth: number;
  wallThickness: number;
  /** 0 = open to the sky. */
  coverThickness: number;
  rackTop: number;
  /** The rack's top section: its cladding, half its height, the passages. */
  rackNodeId: string;
  reach: number;
  channelArea: number;
  hydraulicDiameter: number;
  rodArea: number;
  rodEmissivity: number;
  /** What the pool stands in: the outdoors, or a building's air. */
  outsideNodeId: string;
}

export function addPoolStructure(state: SimulationState, s: PoolStructureSpec): void {
  const height = s.depth - s.rackTop;
  if (!(height > 0)) {
    throw new Error(`[Factory] Pool '${s.poolId}': the fuel reaches ${s.rackTop.toFixed(2)} m above the floor of a ${s.depth.toFixed(2)} m pool. ` +
      `Make the pool deeper, or the racks lower.`);
  }
  const T0 = state.flowNodes.get(s.poolId)!.fluid.temperature;
  const covered = s.coverThickness > 0;
  const plan = s.side * s.side;
  const box: Omit<PoolEnclosure, 'from' | 'to'> = {
    poolId: s.poolId, side: s.side, depth: s.depth, rackTop: s.rackTop,
    rackNodeId: s.rackNodeId, reach: s.reach, channelArea: s.channelArea, hydraulicDiameter: s.hydraulicDiameter,
    rodArea: s.rodArea, rodEmissivity: s.rodEmissivity,
    wallEmissivity: CONCRETE_EMISSIVITY, ...(covered ? { coverEmissivity: CONCRETE_EMISSIVITY } : {}),
  };

  const slab = (id: string, label: string, area: number, thickness: number): string => {
    const layers = wallSegmentThicknesses(thickness, 'concrete', T0);
    const ids = layers.map((_, i) => i === 0 ? id : `${id}-${i + 1}`);
    layers.forEach((dx, i) => {
      const node: ThermalNode = {
        id: ids[i], label: `${label} (layer ${i + 1} of ${layers.length} from the inside)`,
        temperature: T0, mass: area * dx * SOLID_DENSITY.concrete,
        ...solidNodeProperties('concrete', T0),
        characteristicLength: dx, surfaceArea: area, heatGeneration: 0, maxTemperature: CONCRETE_ABLATION_T,
      };
      // (what decomposing takes over and above getting it that hot)
      const latent = CONCRETE_DECOMPOSITION_ENTHALPY - solidHeatContent({ ...node, temperature: CONCRETE_ABLATION_T });
      if (!(latent > 0)) throw new Error(`[Factory] ${id}: concrete holds more heat at ${CONCRETE_ABLATION_T} K than its decomposition takes in all.`);
      node.meltingPoint = CONCRETE_ABLATION_T;
      node.latentHeatFusion = latent;
      state.thermalNodes.set(ids[i], node);
      if (i > 0) {
        state.thermalConnections.push({
          id: `conduction-${ids[i - 1]}-${ids[i]}`, fromNodeId: ids[i - 1], toNodeId: ids[i], conductance: 0,
          layers: { material: 'concrete', area, from: layers[i - 1], to: dx },
        });
      }
    });
    return ids[ids.length - 1];
  };

  const wall = poolWallId(s.poolId), cover = poolCoverId(s.poolId);
  slab(wall, `${s.label} walls over the fuel`, 4 * s.side * height, s.wallThickness);
  state.convectionConnections.push({
    id: `convection-${wall}`, thermalNodeId: wall, flowNodeId: s.poolId, surfaceArea: 4 * s.side * height,
    characteristicDiameter: s.side, tubeBottomElevation: s.rackTop, tubeHeight: height,
    enclosure: { ...box, from: 'wall', to: 'water' },
  });
  state.thermalConnections.push({
    id: `radiation-${s.poolId}-racks-wall`, fromNodeId: s.rackNodeId, toNodeId: wall, conductance: 0,
    enclosure: { ...box, from: 'rack', to: 'wall' },
  });

  if (covered) {
    const outer = slab(cover, `${s.label} cover`, plan, s.coverThickness);
    state.convectionConnections.push({
      // Wet only when the pool is brim-full
      id: `convection-${cover}`, thermalNodeId: cover, flowNodeId: s.poolId, surfaceArea: plan,
      characteristicDiameter: s.side, tubeBottomElevation: s.depth, tubeHeight: 0,
      enclosure: { ...box, from: 'cover', to: 'water' },
    }, {
      id: `convection-${cover}-outer`, thermalNodeId: outer, flowNodeId: s.outsideNodeId, surfaceArea: plan,
      characteristicDiameter: s.side,
    });
    state.thermalConnections.push({
      id: `radiation-${s.poolId}-racks-cover`, fromNodeId: s.rackNodeId, toNodeId: cover, conductance: 0,
      enclosure: { ...box, from: 'rack', to: 'cover' },
    }, {
      id: `radiation-${wall}-cover`, fromNodeId: wall, toNodeId: cover, conductance: 0,
      enclosure: { ...box, from: 'wall', to: 'cover' },
    });
  } else {
    // Straight out, with no surface in the way
    for (const [from, id] of [['rack', s.rackNodeId], ['wall', wall]] as const) {
      state.convectionConnections.push({
        id: `radiation-${s.poolId}-${from}-sky`, thermalNodeId: id, flowNodeId: s.outsideNodeId, surfaceArea: 0,
        enclosure: { ...box, from, to: 'cover' },
      });
    }
  }
  console.log(`[Factory] Pool ${s.poolId}: ${height.toFixed(2)} m of wall over the fuel` +
    (covered ? ` under a ${(s.coverThickness * 1000).toFixed(0)} mm concrete cover` : ', open to the sky'));
}

/**
 * The cover as a slab that can give way (BurstState.neighbourFaces): what it
 * carries besides its own weight, and where the steel is that it hangs on. It
 * lies on the rim, so it bends down in the middle and the steel near its
 * underside does the work - at the depth the slab formulas put it, a tenth of
 * the thickness in.
 */
export function poolCoverFace(state: SimulationState, poolId: string, side: number, thickness: number, label: string): NonNullable<BurstState['neighbourFaces']>[number] {
  const first = poolCoverId(poolId), layers: ThermalNode[] = [];
  for (let id = first; state.thermalNodes.has(id); id = `${first}-${layers.length + 1}`) layers.push(state.thermalNodes.get(id)!);
  const outer = state.convectionConnections.find(c => c.id === `convection-${first}-outer`);
  if (!outer || layers.length === 0) throw new Error(`[Factory] Pool '${poolId}' has a ${thickness} m cover with no temperatures of its own.`);
  // (Nothing pulls at its edges: height 0)
  const { pressure } = floorSlabStrength(
    { shape: 'rectangle', width: side, length: side, height: 0, steelFraction: COVER_STEEL, steelForm: 'rebar', label },
    { wall: thickness, roof: thickness, wallArea: 0, roofArea: side * side, steelVolume: 0, concreteVolume: 0 }, thickness, 1);
  const ownWeight = buildingWallDensity(COVER_STEEL) * 9.81 * thickness;
  if (ownWeight > pressure) {
    console.warn(`[Factory] ${label}: its cover CANNOT HOLD ITSELF UP over ${side} m and will fall in as soon as the ` +
      `simulation runs. Make it thicker, or the pool narrower.`);
  }
  const depth = 0.1 * thickness;
  const middles = layers.map((_, i) => layers.slice(0, i).reduce((z, n) => z + n.characteristicLength, 0) + layers[i].characteristicLength / 2);
  const next = middles.findIndex(z => z > depth), b = next < 0 ? layers.length - 1 : next, a = Math.max(0, b - 1);
  // (Nearer the face than the middle of the first layer, it is as hot as that layer)
  const share = b === a || next < 0 ? 1 : (depth - middles[a]) / (middles[b] - middles[a]);
  return {
    name: 'cover', neighbourNodeId: outer.flowNodeId, threshold: pressure, ownWeight, area: side * side,
    bars: { layers: [layers[a].id, layers[b].id], share, depth }, poolCover: true,
  };
}

/**
 * The cover has given way: the pool is open to what it stands in, and the
 * pieces lie on the rack with the heat they had. They stay there, whatever
 * becomes of the fuel under them. Does nothing the second time.
 */
export function dropPoolCover(state: SimulationState, poolId: string): void {
  const wall = poolWallId(poolId), cover = poolCoverId(poolId);
  const outer = state.convectionConnections.find(c => c.id === `convection-${cover}-outer`);
  if (!outer) return;
  const outside = outer.flowNodeId, top = outer.thermalNodeId;
  const was = state.convectionConnections.find(c => c.id === `convection-${cover}`)!;
  const { from: _from, to: _to, coverEmissivity: _cover, ...space } = was.enclosure!;
  const box: Omit<PoolEnclosure, 'from' | 'to'> = { ...space, rubble: RUBBLE_HIDES };
  const rackId = box.rackNodeId;

  // (New objects throughout: other copies of the state share these)
  state.convectionConnections = state.convectionConnections
    .filter(c => c !== outer)
    .map(c => c === was
      ? { ...c, thermalNodeId: top, surfaceArea: 2 * was.surfaceArea, tubeBottomElevation: box.rackTop, tubeHeight: state.thermalNodes.get(top)!.characteristicLength,
          enclosure: { ...box, from: 'rubble' as const, to: 'water' as const } }
      : c.enclosure?.poolId === poolId ? { ...c, enclosure: { ...box, from: c.enclosure.from, to: c.enclosure.to } } : c);
  for (const [from, id] of [['rack', rackId], ['wall', wall], ['rubble', top]] as const) {
    state.convectionConnections.push({
      id: `radiation-${poolId}-${from}-sky`, thermalNodeId: id, flowNodeId: outside, surfaceArea: 0,
      enclosure: { ...box, from, to: 'cover' },
    });
  }
  state.thermalConnections = state.thermalConnections
    .filter(c => !(c.enclosure?.poolId === poolId && (c.enclosure.from === 'cover' || c.enclosure.to === 'cover')))
    .map(c => c.enclosure?.poolId === poolId ? { ...c, enclosure: { ...box, from: c.enclosure.from, to: c.enclosure.to } } : c);
  state.thermalConnections.push({
    id: `radiation-${poolId}-racks-rubble`, fromNodeId: rackId, toNodeId: cover, conductance: 0,
    enclosure: { ...box, from: 'rack', to: 'rubble' },
  }, {
    id: `radiation-${wall}-rubble`, fromNodeId: wall, toNodeId: top, conductance: 0,
    enclosure: { ...box, from: 'wall', to: 'rubble' },
  });
}

/** Whether a pool's cover has fallen in. */
export function poolCoverFallen(state: Pick<SimulationState, 'burstStates'>, poolId: string): boolean {
  return !!state.burstStates?.get(poolId)?.neighbourFaces?.some(f => f.poolCover && f.failed);
}
