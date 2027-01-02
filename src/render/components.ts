import { drawBubbles } from './bubbles';
import { iceBasketPositions, iceLeftFractions } from '../ice-condenser-geometry';
import { CATALYST_BOTTOM, CATALYST_HEIGHT, recombinerBank } from '../recombiner-geometry';
import { iceLevelOwner } from '../simulation/operators/ice-bed';
import { jetPumpOutline, jetPumpPositions } from '../jet-pump-geometry';
import { separatorBarrelPositions } from '../separator-geometry';
import {
  PlantComponent,
  TankComponent,
  PipeComponent,
  PumpComponent,
  VesselComponent,
  ReactorVesselComponent,
  CoreBarrelComponent,
  ValveComponent,
  HeatExchangerComponent,
  TurbineGeneratorComponent,
  TurbineDrivenPumpComponent,
  CondenserComponent,
  ControllerComponent,
  SwitchyardComponent,
  BuildingComponent,
  CrossVesselComponent,
  SeparatorComponent,
  JetPumpComponent,
  PoolComponent,
  WarehouseComponent,
  ViewState,
  Fluid,
  PhaseLayers,
  Point,
  PlantState,
  Connection,
  RadiantSurface,
  pumpVisualHeight,
  valveVisualHeight,
  generatorSide,
  radiantRingOf,
  drawnRingDiameter,
  IceCondenserComponent, RecombinerComponent,
} from '../types';
import { SimulationState, FlowNode, getTurbineCondenserState, getReactorPowerState, isHxTubeNodeId, hxBundleCount, assignFlowConnectionIds, ENVIRONMENT_NODE_ID } from '../simulation';
import { externalPressureForNode } from '../simulation/operators/burst-operator';
import { PIPE_METRES_PER_STICK, formatMetres, stockedLines } from '../game/stock';
import { reactorBarrelExtent, coreCylinder } from '../reactor-geometry';
import {
  getFluidColor,
  iceBasketColor,
  getTwoPhaseColors,
  plainLiquidColor,
  getFuelColor,
  rgbToString,
  COLORS,
  massQualityToVolumeFraction,
  getNcgVisualization,
  steamPressureOf,
  RGB,
  GasColorInfo,
} from './colors';
import { incandescentColor, incandescentIntensity, hotColor } from './incandescence';
import { evaluateFlammability, FlammabilityStatus, totalMass as ncgTotalMass } from '../simulation/gas-properties';
import { readoutScale } from './readout-scale';
import { chuteUnderBed, chuteVolume } from '../pebble-chute';
import { bedApexAt, bedRadiusAt, bedSurfaceAt, drawnPebbleDiameter, pebbleBedShape, type PebbleBedShape } from './pebble-bed-shape';
import { componentWall, hxShellWall, buildingRings, type BuildingRings, buildingWalls, buildingSpecOf } from '../simulation/wall-sizing';
import { renderElectricalComponent } from './electrical-components';
import type { BreakAnchor } from './break-fx';
import { isSlabFlow, type BrokenSlab } from './slab-break';
import { drawTornSlab } from './slab-break-draw';
import { describeControllerSignal, primaryControllerSignal } from '../simulation/operators/control-system';
import { buildingRooms } from '../simulation/building-rooms';

/**
 * Calculate wall thickness from pressure rating using ASME pressure vessel formula.
 * t = P*R / (S*E - 0.6*P)
 * where:
 *   P = design pressure (Pa)
 *   R = inner radius (m)
 *   S = allowable stress (Pa) - using SA-533 Grade B Class 1 at ~320°C = 172 MPa
 *   E = joint efficiency (1.0 for full radiograph)
 *
 * Returns minimum 2mm wall thickness.
 */
/**
 * Visual height of a component in world metres: the vertical extent the
 * renderer actually draws. Connection elevations are stored relative to the
 * component bottom, and renderers anchor connection endpoints by comparing
 * the stored elevation against (height/2 - port.position.y) using THIS
 * height — so every place that stores, defaults, or compares connection
 * elevations must use this same function. A second height convention
 * anywhere else will detach connection lines from the drawn nozzles.
 *
 * Pumps and valves are drawn larger than their nominal diameter, which is
 * why their visual height is not a plain property lookup.
 */
export function getComponentVisualHeight(component: PlantComponent): number {
  switch (component.type) {
    case 'pump':
      // Matches renderPump (see pumpVisualHeight for the breakdown)
      return pumpVisualHeight(component as PumpComponent);
    case 'valve':
      // The bounding height the renderer anchors the valve drawing with
      // (see valveVisualHeight; the factory pins open nozzles to it too)
      return valveVisualHeight(component as ValveComponent);
    case 'pipe':
      return (component as PipeComponent).diameter || 0.3;
    case 'pool':
      // A pool has no `height`: its vertical extent is the depth it is sunk to
      return (component as PoolComponent).depth || 12;
    case 'warehouse':
      // A shed stands about as tall as it is deep, with a floor-to-eaves
      // minimum that keeps a shallow yard from drawing as a slot
      return Math.max(3, (component as WarehouseComponent).depth || 4);
    default:
      if ('height' in component) return (component as { height: number }).height;
      return 2;
  }
}

/**
 * The wall a component is drawn with: the same wall the simulation heats and
 * bursts (wall-sizing.ts componentWall) - an explicit thickness where the
 * component carries one, otherwise the one its rating and NQA-1 box size.
 * `fallback` only for a component with neither (no rating to size from).
 */
function drawnWallThickness(component: PlantComponent, fallback: number): number {
  const rating = (component as { pressureRating?: number }).pressureRating;
  if (!(rating !== undefined && rating > 0)) {
    return (component as { wallThickness?: number; thickness?: number }).wallThickness
      ?? (component as { thickness?: number }).thickness ?? fallback;
  }
  return componentWall(component, rating)?.thickness ?? fallback;
}

// Convert world coordinates (meters) to screen coordinates (pixels)
export function worldToScreen(point: Point, view: ViewState): Point {
  return {
    x: point.x * view.zoom + view.offsetX,
    y: point.y * view.zoom + view.offsetY,
  };
}

// Seeded random for consistent pixelation pattern
function seededRandom(seed: number): number {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

/** One RGBA cell colour, packed the way a little-endian Uint32 view of ImageData reads it. */
function packCellColor(c: RGB, alpha: number): number {
  return ((Math.round(alpha * 255) << 24) | (Math.round(c.b) << 16) | (Math.round(c.g) << 8) | Math.round(c.r)) >>> 0;
}

let cellScratch: HTMLCanvasElement | null = null;
let cellScratchCtx: CanvasRenderingContext2D | null = null;

/**
 * Paint a grid of `pixelSize` cells over (x, y, width, height), each cell the
 * colour `cellColor(row, col)` returns (packed by packCellColor).
 *
 * The grid goes down as ONE image: the cells are written a pixel apiece into
 * a scratch bitmap and stretched over the area unsmoothed. Filling each cell
 * with its own fillRect cost the browser dearly - a helium plant's vessels
 * came to ~7000 small translucent rects per repaint, drawn under the vessel's
 * clip path, and Chrome's GPU raster spent ~0.7 s flushing them (the frame
 * ran at ~1 fps; without them, 132 ms). The last row and column are cut off
 * at the area's edge just as the per-cell rects were.
 */
function fillCellGrid(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  pixelSize: number,
  cellColor: (row: number, col: number) => number
): void {
  const cols = Math.ceil(width / pixelSize);
  const rows = Math.ceil(height / pixelSize);
  if (!(cols > 0 && rows > 0)) return;

  if (!cellScratch || !cellScratchCtx) {
    cellScratch = document.createElement('canvas');
    // Written from the CPU on every use, so keep it off the GPU
    cellScratchCtx = cellScratch.getContext('2d', { willReadFrequently: true })!;
  }
  if (cellScratch.width < cols || cellScratch.height < rows) {
    const w = Math.max(cellScratch.width, cols);
    const h = Math.max(cellScratch.height, rows);
    cellScratch.width = w;
    cellScratch.height = h;
  }

  const image = cellScratchCtx.createImageData(cols, rows);
  const cells = new Uint32Array(image.data.buffer);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      cells[row * cols + col] = cellColor(row, col);
    }
  }
  cellScratchCtx.putImageData(image, 0, 0);

  const smoothing = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(cellScratch, 0, 0, width / pixelSize, height / pixelSize, x, y, width, height);
  ctx.imageSmoothingEnabled = smoothing;
}

// Time seed that updates every second for animated two-phase effect
export function getTimeSeed(): number {
  return Math.floor(Date.now() / 1000);
}

// Note: renderTwoPhaseFluid was removed and replaced by renderFluidWithNcg
// which handles both two-phase water/steam rendering AND NCG overlay

/**
 * Calculate liquid volume fraction for stratified two-phase display.
 * In construction mode, uses stored fillLevel directly.
 * In simulation mode, derives from mass quality using density ratio.
 *
 * @param component - Component with optional fillLevel property
 * @param fluid - Fluid state with quality and pressure
 * @param isSimulating - Whether simulation is running
 * @returns Liquid volume fraction (0-1), where 1 = fully liquid
 */
export function getLiquidFraction(component: any, fluid: Fluid, isSimulating: boolean): number {
  // In construction mode, use stored fillLevel if available
  if (!isSimulating && component.fillLevel !== undefined) {
    return component.fillLevel;
  }
  // Running: the simulation node's OWN liquid level, copied across by
  // syncSimulationToVisuals. That is the number the physics, the controllers
  // and the career hazards all read, so a level readout cannot disagree with
  // the model that drives it.
  if (fluid.liquidLevelFraction !== undefined) return fluid.liquidLevelFraction;
  // No synced level (a fluid the sync does not reach, or a preview): fall
  // back to the phase split derived from mass quality. This route amplifies
  // any noise in the quality by v_g/v_f, so it is a last resort, not the
  // normal path.
  const massQuality = fluid.quality ?? 0.5;
  const vaporVolumeFraction = massQualityToVolumeFraction(massQuality, fluid.pressure, fluid);
  return 1 - vaporVolumeFraction;
}

/**
 * Where a component's fluid stands in layers, as fractions of its height:
 * clear liquid up to `liquid`, froth from there to `froth` (the two-phase
 * level), the vapour space above. Running, these are the simulation node's
 * own (nodePhaseLayers, which the 3D view draws too). While building, or
 * for a fluid the sync does not reach, the liquid stands clear at its level.
 */
export function getPhaseLayers(component: any, fluid: Fluid, isSimulating: boolean): PhaseLayers {
  if (fluid.phaseLayers && (isSimulating || component.fillLevel === undefined)) return fluid.phaseLayers;
  const level = getLiquidFraction(component, fluid, isSimulating);
  return { liquid: level, froth: level };
}

/**
 * Render a zone with pixelated liquid/vapor based on effective quality.
 * Similar to renderTwoPhaseFluid but for a specific zone.
 */
function renderZoneWithQuality(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  liquidColor: { r: number; g: number; b: number },
  vaporColor: { r: number; g: number; b: number },
  quality: number,
  pixelSize: number = 4
): void {
  const timeSeed = getTimeSeed();

  // Fill background with blended color first to avoid visible gaps between pixels
  const blendedColor = {
    r: Math.round(liquidColor.r * (1 - quality) + vaporColor.r * quality),
    g: Math.round(liquidColor.g * (1 - quality) + vaporColor.g * quality),
    b: Math.round(liquidColor.b * (1 - quality) + vaporColor.b * quality),
  };
  ctx.fillStyle = rgbToString(blendedColor, 0.87);
  ctx.fillRect(x, y, width, height);

  const vaporCell = packCellColor(vaporColor, 0.85);
  const liquidCell = packCellColor(liquidColor, 0.9);
  const qualitySeed = Math.floor(quality * 100) * 10000 + timeSeed * 7919;
  fillCellGrid(ctx, x, y, width, height, pixelSize, (row, col) =>
    // Seeded random based on position + time for the animated pattern;
    // higher quality = more vapor pixels
    seededRandom(row * 1000 + col + qualitySeed) < quality ? vaporCell : liquidCell);
}

/**
 * Cells on a side of a speckle pattern tile. An 8-cell tile repeated up a
 * 300 px tube read as wallpaper - the same little constellation stacked
 * twenty times over. 24 cells makes the repeat long enough that the eye
 * stops finding it.
 */
const TWO_PHASE_TILE_CELLS = 24;

/**
 * Speckle tiles, keyed by everything that changes their content. Rebuilding
 * a 24x24 tile every frame for every band of every bundle is 576 fills each;
 * they only actually change when the second ticks over (getTimeSeed) or the
 * fluid does, so build once and reuse. The CanvasPattern itself is made per
 * call - that part is cheap, and it keeps the tile independent of which
 * context asks for it.
 */
const twoPhaseTileCache = new Map<string, HTMLCanvasElement>();
let twoPhaseTileCacheSeed = -1;

/**
 * Create a CanvasPattern for two-phase fluid rendering.
 * Returns the pattern or null if the fluid is not two-phase.
 *
 * `variant` picks an independent speckle: two regions showing the same
 * quality would otherwise get byte-identical noise, so a boiler's bands and
 * its parallel bundles all wore the same constellation and looked stamped
 * rather than boiling. Pass a distinct number per region.
 */
function createTwoPhasePattern(
  ctx: CanvasRenderingContext2D,
  fluid: Fluid | undefined,
  pixelSize: number = 4,
  variant: number = 0
): CanvasPattern | null {
  if (!fluid || fluid.phase !== 'two-phase' || fluid.quality === undefined) {
    return null;
  }

  const quality = fluid.quality;
  const liquidColor = getFluidColorRGB(fluid, false); // liquid
  const vaporColor = { r: 255, g: 255, b: 255 }; // steam is white

  const timeSeed = getTimeSeed();
  if (timeSeed !== twoPhaseTileCacheSeed) {
    // The speckle animates once a second; drop last second's tiles rather
    // than letting one entry per second accumulate forever
    twoPhaseTileCache.clear();
    twoPhaseTileCacheSeed = timeSeed;
  }

  const qBucket = Math.floor(quality * 100);
  const key = `${pixelSize}|${qBucket}|${variant}|${liquidColor.r},${liquidColor.g},${liquidColor.b}`;
  let patternCanvas = twoPhaseTileCache.get(key);

  if (!patternCanvas) {
    const cells = TWO_PHASE_TILE_CELLS;
    const patternSize = pixelSize * cells;
    patternCanvas = document.createElement('canvas');
    patternCanvas.width = patternSize;
    patternCanvas.height = patternSize;
    const patternCtx = patternCanvas.getContext('2d')!;

    for (let row = 0; row < cells; row++) {
      for (let col = 0; col < cells; col++) {
        // The variant term has to be large and coprime-ish with the row/col
        // strides, or neighbouring variants just shift the same sequence
        const seed = row * 1000 + col + qBucket * 10000
          + timeSeed * 7919 + variant * 104729;
        const isVapor = seededRandom(seed) < quality;

        const color = isVapor ? vaporColor : liquidColor;
        patternCtx.fillStyle = `rgb(${color.r}, ${color.g}, ${color.b})`;
        patternCtx.fillRect(col * pixelSize, row * pixelSize, pixelSize, pixelSize);
      }
    }
    twoPhaseTileCache.set(key, patternCanvas);
  }

  return ctx.createPattern(patternCanvas, 'repeat');
}

/**
 * Get fluid color as RGB object for pattern creation.
 */
function getFluidColorRGB(fluid: Fluid, isVapor: boolean = false): RGB {
  const plain = plainLiquidColor(fluid);
  if (plain && !isVapor) return plain;
  // Get temperature-based blue color for liquid water
  const T = fluid.temperature || 293;
  const T_norm = Math.max(0, Math.min(1, (T - 273) / (647 - 273)));

  if (isVapor) {
    return { r: 255, g: 255, b: 255 }; // White steam
  }

  // Liquid: blue that gets lighter at higher temps
  const r = Math.round(30 + T_norm * 150);
  const g = Math.round(100 + T_norm * 100);
  const b = Math.round(200 + T_norm * 55);
  return { r, g, b };
}

// Steam color for mixed gas rendering (white)
export const STEAM_COLOR: RGB = { r: 255, g: 255, b: 255 };

// Threshold below which steam is not shown in mixed-gas rendering
export const STEAM_VISIBILITY_THRESHOLD = 0.02; // 2%

/**
 * Render NCG (non-condensible gases) in vapor space as a mixed-gas display.
 *
 * When steam fraction >= 2%: pixelated rendering with steam as white pixels
 *   interspersed with NCG species pixels (air, N2, O2, H2, etc.)
 * When steam fraction < 2%: pure NCG rendering (solid air or pixelated NCG)
 *
 * This replaces the old overlay approach which caused blending artifacts.
 */
function renderNcgOverlay(
  ctx: CanvasRenderingContext2D,
  ncgViz: { isAir: boolean; blendedColor: RGB; gasColors: GasColorInfo[]; totalMoles: number },
  x: number,
  y: number,
  width: number,
  height: number,
  ncgFraction: number,  // Fraction of the vapor space that is NCG (by partial pressure)
  pixelSize: number = 4
): void {
  if (ncgFraction <= 0.01) return; // Skip if negligible NCG

  const steamFraction = 1 - ncgFraction;
  const timeSeed = getTimeSeed();

  // If steam is below threshold, show pure NCG (no steam pixels)
  if (steamFraction < STEAM_VISIBILITY_THRESHOLD) {
    // Pure NCG rendering
    if (ncgViz.isAir) {
      // Air gets solid blended rendering
      ctx.fillStyle = rgbToString(ncgViz.blendedColor, 1.0);
      ctx.fillRect(x, y, width, height);
      return;
    }

    // Non-air NCG: pixelated rendering of just the NCG species
    ctx.fillStyle = rgbToString(ncgViz.blendedColor, 1.0);
    ctx.fillRect(x, y, width, height);

    const speciesCells = ncgViz.gasColors.map(g => packCellColor(g.color, 0.9));
    const fallbackCell = packCellColor(ncgViz.blendedColor, 0.9);
    fillCellGrid(ctx, x, y, width, height, pixelSize, (row, col) => {
      // Pick which gas species this pixel represents
      const speciesRand = seededRandom(row * 2000 + col + timeSeed * 7919);
      let cumulative = 0;
      for (let i = 0; i < ncgViz.gasColors.length; i++) {
        cumulative += ncgViz.gasColors[i].fraction;
        if (speciesRand < cumulative) return speciesCells[i];
      }
      return fallbackCell;
    });
    return;
  }

  // Steam + NCG mixture: pixelated rendering with both steam and NCG as distinct species
  // Steam is shown as white pixels, NCG species as their respective colors

  // Build combined species list: steam + NCG gases
  // Fractions are already normalized (steamFraction + ncgFraction = 1)
  interface MixedGasInfo {
    label: string;
    color: RGB;
    fraction: number;
  }

  const mixedGases: MixedGasInfo[] = [
    { label: 'Steam', color: STEAM_COLOR, fraction: steamFraction },
  ];

  // Add NCG species with their fractions scaled by ncgFraction
  for (const gasInfo of ncgViz.gasColors) {
    mixedGases.push({
      label: String(gasInfo.species),
      color: gasInfo.color,
      fraction: gasInfo.fraction * ncgFraction,
    });
  }

  // Fill background with blended color to avoid gaps
  const blendedBg = {
    r: STEAM_COLOR.r * steamFraction + ncgViz.blendedColor.r * ncgFraction,
    g: STEAM_COLOR.g * steamFraction + ncgViz.blendedColor.g * ncgFraction,
    b: STEAM_COLOR.b * steamFraction + ncgViz.blendedColor.b * ncgFraction,
  };
  ctx.fillStyle = rgbToString(blendedBg, 0.85);
  ctx.fillRect(x, y, width, height);

  const mixedCells = mixedGases.map(g => packCellColor(g.color, 0.9));
  const fallbackCell = packCellColor(blendedBg, 0.9);
  fillCellGrid(ctx, x, y, width, height, pixelSize, (row, col) => {
    // Pick which gas (steam or NCG species) this pixel represents
    const speciesRand = seededRandom(row * 2000 + col + timeSeed * 7919);
    let cumulative = 0;
    for (let i = 0; i < mixedGases.length; i++) {
      cumulative += mixedGases[i].fraction;
      if (speciesRand < cumulative) return mixedCells[i];
    }
    return fallbackCell;
  });
}

/**
 * Render a flammability/detonability indicator icon in the vapor space.
 * Shows a flame icon for flammable mixtures, explosion icon for detonable.
 *
 * @param ctx - Canvas context
 * @param status - Flammability status from evaluateFlammability()
 * @param centerX - X position for icon center
 * @param centerY - Y position for icon center
 * @param size - Icon diameter in pixels
 */
function renderFlammabilityIndicator(
  ctx: CanvasRenderingContext2D,
  status: FlammabilityStatus,
  centerX: number,
  centerY: number,
  size: number
): void {
  if (status === 'safe') return;

  const radius = size / 2;

  ctx.save();
  ctx.translate(centerX, centerY);

  // Draw black circle background
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.fill();
  ctx.strokeStyle = status === 'detonable' ? '#ff4444' : '#ffaa00';
  ctx.lineWidth = Math.max(1, size * 0.08);
  ctx.stroke();

  if (status === 'flammable') {
    // Draw flame icon
    const flameScale = radius * 0.7;
    ctx.fillStyle = '#ff6600';

    // Flame shape using bezier curves
    ctx.beginPath();
    ctx.moveTo(0, -flameScale * 0.9);
    // Left side of flame
    ctx.bezierCurveTo(
      -flameScale * 0.3, -flameScale * 0.5,
      -flameScale * 0.5, -flameScale * 0.1,
      -flameScale * 0.4, flameScale * 0.4
    );
    ctx.bezierCurveTo(
      -flameScale * 0.3, flameScale * 0.6,
      -flameScale * 0.1, flameScale * 0.7,
      0, flameScale * 0.8
    );
    // Right side of flame (mirror)
    ctx.bezierCurveTo(
      flameScale * 0.1, flameScale * 0.7,
      flameScale * 0.3, flameScale * 0.6,
      flameScale * 0.4, flameScale * 0.4
    );
    ctx.bezierCurveTo(
      flameScale * 0.5, -flameScale * 0.1,
      flameScale * 0.3, -flameScale * 0.5,
      0, -flameScale * 0.9
    );
    ctx.fill();

    // Inner yellow highlight
    ctx.fillStyle = '#ffcc00';
    ctx.beginPath();
    ctx.moveTo(0, -flameScale * 0.5);
    ctx.bezierCurveTo(
      -flameScale * 0.15, -flameScale * 0.2,
      -flameScale * 0.2, flameScale * 0.1,
      -flameScale * 0.1, flameScale * 0.4
    );
    ctx.bezierCurveTo(
      -flameScale * 0.05, flameScale * 0.5,
      flameScale * 0.05, flameScale * 0.5,
      flameScale * 0.1, flameScale * 0.4
    );
    ctx.bezierCurveTo(
      flameScale * 0.2, flameScale * 0.1,
      flameScale * 0.15, -flameScale * 0.2,
      0, -flameScale * 0.5
    );
    ctx.fill();
  } else {
    // Draw explosion icon for detonable
    const explScale = radius * 0.65;
    ctx.fillStyle = '#ff2200';

    // Draw starburst explosion shape
    const points = 8;
    ctx.beginPath();
    for (let i = 0; i < points * 2; i++) {
      const angle = (i * Math.PI) / points - Math.PI / 2;
      const r = i % 2 === 0 ? explScale : explScale * 0.45;
      const px = Math.cos(angle) * r;
      const py = Math.sin(angle) * r;
      if (i === 0) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.closePath();
    ctx.fill();

    // Inner yellow core
    ctx.fillStyle = '#ffcc00';
    ctx.beginPath();
    ctx.arc(0, 0, explScale * 0.3, 0, Math.PI * 2);
    ctx.fill();

    // White center flash
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(0, 0, explScale * 0.15, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

/**
 * Calculate the NCG fraction (by partial pressure) in vapor space.
 * Returns 0 if liquid-only or no NCG present.
 *
 * For ideal gases at the same T and V, mole fraction = partial pressure fraction.
 * NCG moles were calculated from partial pressures using n = PV/RT.
 * Using the same formula to convert back gives us the pressure ratio.
 *
 * In construction mode, V=1 m³ is used as canonical volume.
 * In simulation mode, fluid.volume contains the actual node volume.
 *
 * NCG fraction = P_ncg / (P_steam + P_ncg)
 */
export function calculateNcgFraction(fluid: Fluid): number {
  if (!fluid.ncg) return 0;
  if (fluid.phase === 'liquid') return 0; // NCG only visible in vapor/two-phase

  // Get NCG visualization to check if there's meaningful NCG
  const ncgViz = getNcgVisualization(fluid.ncg);
  if (!ncgViz || ncgViz.totalMoles <= 0) return 0;

  // (a salt or a metal has next to no vapour: what is over it is the gas)
  if (fluid.coolant && fluid.coolant !== 'water') return 1;

  // NCG partial pressure from moles using ideal gas law: P = nRT/V
  // Use fluid.volume if available (simulation mode), otherwise V=1 (construction mode)
  const ncgMoles = ncgViz.totalMoles;
  const R = 8.314; // J/(mol·K)
  const T = fluid.temperature || 400; // K
  const V = fluid.gasVolume ?? fluid.volume ?? 1; // m³ - the vapour space when the simulation stamped the moles

  const P_ncg = (ncgMoles * R * T) / V; // Pa
  // Dalton: the total is the steam partial the fluid declares plus the gas it
  // is carrying. Reading fluid.pressure as the total is only right when the
  // per-frame sync wrote it; the construction write-back leaves the STEAM
  // partial there, and a bar of air over 17 mbar of steam then read as a
  // 58x "fraction".
  const P_total = steamPressureOf(fluid) + P_ncg;

  if (P_total <= 0) return 0;

  // NCG fraction of total pressure (for vapor space visualization)
  return P_ncg / P_total;
}

/**
 * Render a fluid in its layers (getPhaseLayers): clear liquid at the bottom,
 * froth specked by its void fraction on it, and the vapour space on top.
 * Steam carried down into the water and spray in the steam speck those too.
 * With more than 1% non-condensible gas the vapour space is specked by what
 * it is a mixture of (renderNcgOverlay), otherwise it is plain steam.
 */
export function renderFluidWithNcg(
  ctx: CanvasRenderingContext2D,
  fluid: Fluid,
  x: number,
  y: number,
  width: number,
  height: number,
  layers: PhaseLayers,
  pixelSize: number = 4
): void {
  const ncgFrac = calculateNcgFraction(fluid);
  const ncgViz = ncgFrac > 0.01 ? getNcgVisualization(fluid.ncg, fluid.temperature) : null;
  const liquidHeight = height * layers.liquid;
  const vaporHeight = height * (1 - layers.froth);
  const frothHeight = height - liquidHeight - vaporHeight;

  if (vaporHeight > 0) {
    if (ncgViz) {
      renderNcgOverlay(ctx, ncgViz, x, y, width, vaporHeight, ncgFrac, pixelSize);
    } else {
      ctx.fillStyle = getFluidColor({ ...fluid, phase: 'vapor', quality: 1 });
      ctx.fillRect(x, y, width, vaporHeight);
    }
  }
  const spaceVoid = layers.spaceVoid ?? 1, liquidVoid = layers.liquidVoid ?? 0;
  if (vaporHeight > 0 && spaceVoid < 0.995) {
    // Under half a cell in a hundred there is nothing to see
    const { liquid, vapor } = getTwoPhaseColors(fluid);
    renderZoneWithQuality(ctx, x, y, width, vaporHeight, liquid, vapor, spaceVoid, pixelSize);
  }
  if (frothHeight > 0) {
    const { liquid, vapor, quality } = getTwoPhaseColors(fluid);   // quality: a volume fraction
    renderZoneWithQuality(ctx, x, y + vaporHeight, width, frothHeight, liquid, vapor, layers.frothVoid ?? quality, pixelSize);
  }
  if (liquidHeight > 0 && liquidVoid > 0.005) {
    const { liquid, vapor } = getTwoPhaseColors(fluid);
    renderZoneWithQuality(ctx, x, y + height - liquidHeight, width, liquidHeight, liquid, vapor, liquidVoid, pixelSize);
  } else if (liquidHeight > 0) {
    ctx.fillStyle = getFluidColor({ ...fluid, phase: 'liquid', quality: 0 });
    ctx.fillRect(x, y + height - liquidHeight, width, liquidHeight);
  }

  // Render flammability indicator if hydrogen is present in vapor space
  if (fluid.ncg && fluid.ncg.H2 > 0 && vaporHeight > 0) {
    // Calculate steam mole fraction for inerting check
    // Steam partial pressure = P_total - P_ncg
    const R = 8.314; // J/(mol·K)
    const T = fluid.temperature || 400; // K
    const V = fluid.gasVolume ?? fluid.volume ?? 1; // m³ - the vapour space when the simulation stamped the moles
    const ncgMoles = ncgViz ? ncgViz.totalMoles : 0;
    const P_ncg = (ncgMoles * R * T) / V;
    const P_steam = steamPressureOf(fluid);
    const P_total = P_steam + P_ncg;

    // Convert steam pressure to moles: n = PV/RT
    const steamMoles = (P_steam * V) / (R * T);
    const totalMolesInVapor = steamMoles + ncgMoles;
    const steamMoleFraction = totalMolesInVapor > 0 ? steamMoles / totalMolesInVapor : 0;

    const flammabilityStatus = evaluateFlammability(fluid.ncg, steamMoleFraction, P_total);

    if (flammabilityStatus !== 'safe') {
      // Position indicator in center of vapor space
      const indicatorSize = Math.min(width, vaporHeight) * 0.4;
      const indicatorX = x + width / 2;
      const indicatorY = y + vaporHeight / 2;

      renderFlammabilityIndicator(ctx, flammabilityStatus, indicatorX, indicatorY, indicatorSize);
    }
  }
}

export function screenToWorld(point: Point, view: ViewState): Point {
  return {
    x: (point.x - view.offsetX) / view.zoom,
    y: (point.y - view.offsetY) / view.zoom,
  };
}

/** Result of world-to-screen projection with scale factor for perspective */
export interface WorldToScreenResult {
  pos: Point;
  scale: number;
}

/** Function type for world-to-screen projection with elevation */
export type WorldToScreenFn = (pos: Point, elevation?: number) => WorldToScreenResult;

// Main component renderer - dispatches to specific renderers
export function renderComponent(
  ctx: CanvasRenderingContext2D,
  component: PlantComponent,
  view: ViewState,
  isSelected: boolean = false,
  skipPorts: boolean = false,
  connections?: Connection[],
  isSimulating: boolean = false,
  plantState?: PlantState,
  worldToScreenFn?: WorldToScreenFn,
  /** A building's floor slabs, or a pool's cover, that have given way (slab-break.ts). */
  broken: readonly BrokenSlab[] = []
): void {
  // Note: Context is already transformed to component position by caller
  // We no longer transform here to support isometric projection

  // Dispatch to specific renderer
  switch (component.type) {
    case 'tank':
      renderTank(ctx, component, view, isSimulating);
      break;
    case 'pipe':
      renderPipe(ctx, component, view);
      break;
    case 'pump':
      renderPump(ctx, component, view);
      break;
    case 'vessel':
      renderVessel(ctx, component, view, isSimulating, plantState);
      break;
    case 'valve':
      renderValve(ctx, component, view, connections);
      break;
    case 'heatExchanger':
      renderHeatExchanger(ctx, component, view);
      break;
    case 'turbine-generator':
      renderTurbineGenerator(ctx, component, view);
      break;
    case 'turbine-driven-pump':
      renderTurbineDrivenPump(ctx, component, view);
      break;
    case 'condenser':
      renderCondenser(ctx, component, view);
      break;
    case 'reactorVessel':
      renderReactorVessel(ctx, component as ReactorVesselComponent, view, connections, isSimulating, plantState);
      break;
    case 'controller':
      renderController(ctx, component as ControllerComponent, view);
      break;
    case 'switchyard':
      renderSwitchyard(ctx, component as SwitchyardComponent, view, plantState, worldToScreenFn);
      break;
    case 'building':
      renderBuilding(ctx, component as BuildingComponent, view, isSimulating, worldToScreenFn, isSelected, broken);
      break;
    case 'recombiner':
      renderRecombiner(ctx, component, view);
      break;
    case 'iceCondenser':
      renderIceCondenser(ctx, component, view, isSimulating);
      break;
    case 'jetPump':
      renderJetPumps(ctx, component, view, isSimulating);
      break;
    case 'separator':
      renderSeparator(ctx, component, view, isSimulating);
      break;
    case 'crossVessel':
      renderCrossVessel(ctx, component as CrossVesselComponent, view, isSimulating, worldToScreenFn);
      break;
    case 'pool':
      renderPool(ctx, component as PoolComponent, view, isSimulating, broken[0]);
      break;
    case 'warehouse':
      renderWarehouse(ctx, component as WarehouseComponent, view);
      break;
    case 'bus':
    case 'transformer':
    case 'breaker':
    case 'diesel-generator':
    case 'battery':
      renderElectricalComponent(ctx, component, view);
      break;
  }

  // Draw selection highlight
  // Cylindrical buildings in perspective mode draw their own highlight along
  // the wall band inside renderBuilding (the generic box would sit on the floor).
  const drawsOwnHighlight = component.type === 'building' &&
    (component as BuildingComponent).shape === 'cylinder' && !!worldToScreenFn;
  if (isSelected && !drawsOwnHighlight) {
    ctx.strokeStyle = COLORS.selectionHighlight;
    ctx.lineWidth = 3;
    const bounds = getComponentBounds(component, view);
    ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
  }

  // Draw ports (skip in isometric mode where they're rendered separately)
  if (!skipPorts) {
    renderPorts(ctx, component, view);
  }
}

function renderTank(ctx: CanvasRenderingContext2D, tank: TankComponent, view: ViewState, isSimulating: boolean = false): void {
  const w = tank.width * view.zoom;
  const h = tank.height * view.zoom;

  // A tank that IS a terrain water body (a sea, a lake) has no vessel to
  // draw. Both views suppress it and let the painted water stand for it
  // (grid-view.ts, terrain-3d.ts). This is only reached when the plant's
  // terrain has no body of that name - then all it can honestly show is the
  // water surface itself: a low band at the component's own water line,
  // wide enough to pipe to and small enough not to pretend to be a tank.
  if (tank.waterBody) {
    const surface = h * ((tank.fillLevel ?? 0.5) - 0.5);
    const band = Math.max(2, h * 0.06);
    ctx.fillStyle = 'rgba(40, 100, 165, 0.75)';
    ctx.fillRect(-w / 2, -surface - band, w, band * 2);
    ctx.strokeStyle = 'rgba(170, 210, 235, 0.9)';
    ctx.lineWidth = Math.max(1, band * 0.35);
    ctx.beginPath();
    ctx.moveTo(-w / 2, -surface);
    ctx.lineTo(w / 2, -surface);
    ctx.stroke();
    return;
  }

  const ring = radiantRingOf(tank);
  if (ring) {
    renderStandpipeRing(ctx, tank, ring, view, isSimulating);
    return;
  }

  const wallThickness = drawnWallThickness(tank, 0.01);
  const wallPx = Math.max(2, wallThickness * view.zoom);

  // Outer wall
  const endHalo = beginHeatHalo(ctx, tank.wallTemperature);
  ctx.fillStyle = hotColor(COLORS.steel, tank.wallTemperature);
  ctx.fillRect(-w / 2, -h / 2, w, h);
  endHalo();

  // Inner area (show fluid if present)
  const innerW = w - wallPx * 2;
  const innerH = h - wallPx * 2;

  if (tank.fluid) {
    const layers = getPhaseLayers(tank, tank.fluid, isSimulating);
    // Use renderFluidWithNcg which handles both water/steam and NCG overlay
    renderFluidWithNcg(ctx, tank.fluid, -innerW / 2, -innerH / 2, innerW, innerH, layers);
  } else {
    // Empty - dark interior
    ctx.fillStyle = '#111';
    ctx.fillRect(-innerW / 2, -innerH / 2, innerW, innerH);
  }

  // Highlight edges
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 1;
  ctx.strokeRect(-w / 2, -h / 2, w, h);
}

/**
 * A bank of swirl separators, front view: the barrels that show from in front,
 * each cut open to show the water film on its wall and the steam core inside
 * it, as thick as the simulation has them.
 */
function renderSeparator(ctx: CanvasRenderingContext2D, s: SeparatorComponent, view: ViewState, isSimulating: boolean): void {
  const z = view.zoom, h = s.height * z;
  const D = s.barrelDiameter * z;
  const wall = Math.min(Math.max(1, drawnWallThickness(s, 0.005) * z), D / 4);
  const bore = D - 2 * wall;
  // Those a viewer in front of the bank sees, the farther ones first
  const seen: number[] = [];
  for (const p of separatorBarrelPositions(s.units, s.barrelDiameter).sort((a, b) => a.y - b.y)) {
    if (!seen.some(x => Math.abs(x - p.x) < 0.3 * s.barrelDiameter)) seen.push(p.x);
  }
  seen.reverse();
  const layers = s.fluid ? getPhaseLayers(s, s.fluid, isSimulating) : { liquid: 0, froth: 0 };
  // The level is the share of the cross-section the film takes, from the wall in
  const core = bore * Math.sqrt(Math.max(0, 1 - layers.froth));
  const endHalo = beginHeatHalo(ctx, s.wallTemperature);
  // The swirl vanes, round their hub halfway up: the leaning edges of the near ones
  const hub = 0.3 * bore, chord = 0.4 * D, lean = chord / 2 * Math.tan(s.vaneAngle * Math.PI / 180);
  const drawVanes = (x: number): void => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x - bore / 2, -chord / 2, bore, chord);
    ctx.clip();
    ctx.strokeStyle = '#3c444c';
    ctx.lineWidth = Math.max(1, 0.05 * D);
    for (const at of [-0.42, -0.25, 0, 0.25, 0.42]) {
      ctx.beginPath();
      ctx.moveTo(x + at * bore - lean, chord / 2);
      ctx.lineTo(x + at * bore + lean, -chord / 2);
      ctx.stroke();
    }
    ctx.restore();
    ctx.fillStyle = '#5a646e';
    ctx.fillRect(x - hub / 2, -chord / 2, hub, chord);
  };
  for (const at of seen) {
    const x = at * z;
    ctx.fillStyle = hotColor(COLORS.steel, s.wallTemperature);
    ctx.fillRect(x - D / 2, -h / 2, D, h);
    if (!s.fluid) {
      ctx.fillStyle = '#111';
      ctx.fillRect(x - bore / 2, -h / 2, bore, h);
      drawVanes(x);
      continue;
    }
    renderFluidWithNcg(ctx, s.fluid, x - bore / 2, -h / 2, bore, h, { ...layers, liquid: 1, froth: 1 });
    if (core > 0) {
      renderFluidWithNcg(ctx, s.fluid, x - core / 2, -h / 2, core, h, { ...layers, liquid: 0, froth: 0 });
    }
    drawVanes(x);
  }
  endHalo();
}

/**
 * A bank of jet pumps, front view: bell, throat and diffuser cut open to show
 * what is in them, with the nozzle down the middle of the bell.
 */
function renderJetPumps(ctx: CanvasRenderingContext2D, j: JetPumpComponent, view: ViewState, isSimulating: boolean): void {
  const z = view.zoom, H = j.height, outline = jetPumpOutline(j);
  const wall = Math.min(Math.max(1, drawnWallThickness(j, 0.005) * z), 0.2 * j.throatDiameter * z);
  const shape = (x: number, grow: number): void => {
    ctx.beginPath();
    for (const o of outline) ctx.lineTo(x - o.bore / 2 * z - grow, (H / 2 - o.z) * z);
    for (const o of [...outline].reverse()) ctx.lineTo(x + o.bore / 2 * z + grow, (H / 2 - o.z) * z);
    ctx.closePath();
  };
  const layers = j.fluid ? getPhaseLayers(j, j.fluid, isSimulating) : undefined;
  const wide = Math.max(...outline.map(o => o.bore)) * z;
  const endHalo = beginHeatHalo(ctx, j.wallTemperature);
  // (half of a ring: from in front each of the other half stands over one of these)
  for (const at of jetPumpPositions(j).filter(p => p.y > -0.01 * j.outletDiameter || !j.ringDiameter).sort((a, b) => b.y - a.y)) {
    const x = at.x * z;
    shape(x, wall);
    ctx.fillStyle = hotColor(COLORS.steel, j.wallTemperature);
    ctx.fill();
    ctx.save();
    shape(x, 0);
    ctx.clip();
    if (j.fluid && layers) renderFluidWithNcg(ctx, j.fluid, x - wide / 2, -H / 2 * z, wide, H * z, layers);
    else { ctx.fillStyle = '#111'; ctx.fillRect(x - wide / 2, -H / 2 * z, wide, H * z); }
    ctx.restore();
    // The nozzle, narrowing to its bore where the throat begins
    const top = -H / 2 * z, tip = (H / 2 - outline[2].z) * z, d = j.nozzleDiameter / 2 * z, pipe = Math.min(1.6 * d, 0.8 * j.throatDiameter / 2 * z);
    ctx.beginPath();
    ctx.moveTo(x - pipe, top); ctx.lineTo(x + pipe, top); ctx.lineTo(x + d, tip); ctx.lineTo(x - d, tip);
    ctx.closePath();
    ctx.fillStyle = '#5a646e';
    ctx.fill();
  }
  endHalo();
}

/**
 * A radiant tank, front view: the bank of standpipes it lumps into one node,
 * standing on the circle its radiantSurface describes, with a ring header
 * across the bottom and the top.
 *
 * Only the back half of the ring is drawn. The front half would stand
 * between the viewer and the vessel the panels exist to watch; leaving it
 * out is the cut-away every other vessel drawing already is. The painter
 * sorts the ring behind whatever stands at its centre (paintDepthY), so
 * the vessel covers the middle of the bank and the tubes show either side,
 * crowding together toward the edges the way a cylinder of them does.
 *
 * How many tubes there are is the model's own: the tank's water volume
 * divided by one tube's bore times the bank height. So the picture has as
 * many standpipes as the inventory the physics is carrying would fill.
 */
function renderStandpipeRing(
  ctx: CanvasRenderingContext2D, tank: TankComponent, ring: RadiantSurface, view: ViewState, isSimulating: boolean
): void {
  const zoom = view.zoom;
  const R = ring.diameter / 2 * zoom;
  const h = tank.height * zoom;
  const bore = ring.hydraulicDiameter ?? ring.diameter;
  const od = bore + 2 * ring.thickness;
  // Same volume the factory gives the node (factory.ts createFlowNodes)
  const stored = (tank as { volume?: number }).volume;
  const volume = stored !== undefined ? stored : Math.PI * Math.pow(tank.width / 2, 2) * tank.height;
  const perTube = Math.PI / 4 * bore * bore * tank.height;
  const count = Math.max(1, Math.round(volume / perTube));

  // Tubes whose centre is behind the ring's centre line, farthest first so
  // the nearer ones (toward the edges) overlap them
  const xs: number[] = [];
  for (let k = 0; k < count; k++) {
    const theta = (2 * Math.PI * (k + 0.5)) / count;
    if (Math.sin(theta) > 0) xs.push(R * Math.cos(theta));
  }
  xs.sort((a, b) => Math.abs(a) - Math.abs(b));

  // Drawn no thinner than a hairline of steel round a hairline of water, so
  // what is in the tubes stays visible at plant scale
  const tubeW = Math.max(2, od * zoom);
  const wallPx = Math.max(0.5, ring.thickness * zoom);
  const boreW = Math.max(1, tubeW - 2 * wallPx);

  ctx.fillStyle = COLORS.steel;
  for (const x of xs) ctx.fillRect(x - tubeW / 2, -h / 2, tubeW, h);

  ctx.save();
  ctx.beginPath();
  for (const x of xs) ctx.rect(x - boreW / 2, -h / 2, boreW, h);
  ctx.clip();
  if (tank.fluid) {
    const layers = getPhaseLayers(tank, tank.fluid, isSimulating);
    renderFluidWithNcg(ctx, tank.fluid, -R, -h / 2, 2 * R, h, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(-R, -h / 2, 2 * R, h);
  }
  ctx.restore();

  // Ring headers the tubes rise out of and into
  const headerH = Math.max(2, 2.5 * od * zoom);
  for (const y of [-h / 2, h / 2 - headerH]) {
    ctx.fillStyle = COLORS.steel;
    ctx.fillRect(-R - tubeW / 2, y, 2 * R + tubeW, headerH);
    ctx.strokeStyle = COLORS.steelHighlight;
    ctx.lineWidth = 1;
    ctx.strokeRect(-R - tubeW / 2, y, 2 * R + tubeW, headerH);
  }
}

/**
 * An ice condenser, front view: the back half of its ring of baskets (the
 * front would hide what it stands round), as white as the ice left in them,
 * over the plenum the steam comes in by. Fewer and fatter than there are.
 */
/** A bank of recombiners from the front: each a box with its catalyst plates showing at the foot and a grille for the hot gas at the top. */
function renderRecombiner(ctx: CanvasRenderingContext2D, c: RecombinerComponent, view: ViewState): void {
  const zoom = view.zoom, h = c.height * zoom, bank = recombinerBank(c), w = bank.unitWidth * zoom;
  const T = c.recombining?.catalyst;
  const foot = h / 2 - CATALYST_BOTTOM * zoom, plates = CATALYST_HEIGHT * zoom;
  const line = Math.max(0.5, 0.02 * zoom);
  for (const { x } of bank.at.slice(0, bank.columns)) {
    const left = x * zoom - w / 2;
    // The opening the plates stand in, and the box over it on its two side walls
    ctx.fillStyle = '#15181b';
    ctx.fillRect(left, foot - plates, w, h / 2 - foot + plates);
    ctx.fillStyle = COLORS.steelHighlight;
    ctx.fillRect(left, -h / 2, w, h - (h / 2 - foot) - plates);
    ctx.fillRect(left, foot - plates, 2 * line, h / 2 - foot + plates);
    ctx.fillRect(left + w - 2 * line, foot - plates, 2 * line, h / 2 - foot + plates);

    const n = Math.max(3, Math.round(bank.unitWidth / 0.06)), pitch = (w - 4 * line) / n;
    const endHalo = beginHeatHalo(ctx, T);
    ctx.fillStyle = hotColor('#8c8478', T);
    for (let i = 0; i < n; i++) ctx.fillRect(left + 2 * line + (i + 0.25) * pitch, foot - plates, pitch / 2, plates);
    endHalo();

    ctx.fillStyle = '#22272c';
    for (let k = 0; k < 4; k++) ctx.fillRect(left + 0.1 * w, -h / 2 + (0.07 + 0.045 * k) * h, 0.8 * w, 0.022 * h);
    ctx.strokeStyle = COLORS.steelDark;
    ctx.lineWidth = line;
    ctx.strokeRect(left, -h / 2, w, h);
  }
}

function renderIceCondenser(ctx: CanvasRenderingContext2D, c: IceCondenserComponent, view: ViewState, isSimulating: boolean): void {
  const zoom = view.zoom, R = c.outerDiameter / 2 * zoom, h = c.height * zoom, bed = c.bedHeight * zoom;
  if (c.fluid) {
    renderFluidWithNcg(ctx, c.fluid, -R, -h / 2, 2 * R, h, getPhaseLayers(c, c.fluid, isSimulating));
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(-R, -h / 2, 2 * R, h);
  }
  const { at, diameter } = iceBasketPositions(c, 240);
  const w = Math.max(1, diameter * zoom), left = iceLeftFractions(c), tall = bed / left.length;
  for (const p of at.filter(q => q.y > 0).sort((a, b) => b.y - a.y)) {
    left.forEach((f, k) => {
      const x = p.x * zoom - w / 2, y = -h / 2 + bed - (k + 1) * tall;
      ctx.fillStyle = rgbToString(iceBasketColor(f));
      ctx.fillRect(x, y, w, tall);
      ctx.strokeStyle = 'rgba(40, 55, 70, 0.55)';
      ctx.lineWidth = Math.max(0.5, 0.04 * zoom);
      ctx.strokeRect(x, y, w, tall);
    });
  }
  // The floor of the plenum, and the frame the baskets stand on
  ctx.fillStyle = COLORS.steel;
  const beam = Math.max(2, 0.25 * zoom);
  ctx.fillRect(-R, h / 2 - beam, 2 * R, beam);
  ctx.fillRect(-R, -h / 2 + bed, 2 * R, beam);
}

/**
 * Spent-fuel pool, front view: a concrete box sunk into the ground, the
 * water standing in it, and the racks of fuel on the floor. The racks are
 * drawn where the model puts them - rackBottomElevation up from the floor,
 * rackHeight tall - so what the picture says about the water covering the
 * fuel is what the heat-transfer model is actually doing.
 */
/**
 * Radiant halo for a hot shell: the next fill/stroke casts a soft glow in
 * the emission colour, as bright as the glow is. Returns the restore call.
 * Cheap in practice - component drawings are cached as sprites.
 */
function beginHeatHalo(ctx: CanvasRenderingContext2D, T: number | undefined): () => void {
  const a = T === undefined ? 0 : incandescentIntensity(T);
  if (!(a > 0.01)) return () => {};
  const c = incandescentColor({ r: 0, g: 0, b: 0 }, T as number);
  ctx.save();
  ctx.shadowColor = `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.min(1, 1.5 * a).toFixed(3)})`;
  ctx.shadowBlur = 4 + 24 * a;
  return () => ctx.restore();
}

export const RACK_STEEL: RGB = { r: 104, g: 114, b: 122 };

/** Rack/cladding colour at temperature: steel grey, glowing at its
 *  blackbody colour once hot enough to (dull red from ~900 K). */
export function poolRackColor(rackTemperatureK: number): RGB {
  return incandescentColor(RACK_STEEL, rackTemperatureK);
}

/** How wide the k-th assembly still is where `left` of the fuel is standing, as a share of its width. */
export function assemblyWidth(left: number, k: number): number {
  const x = Math.sin(k * 91.7 + 13.1) * 21374.1234;
  return Math.sqrt(Math.max(0, left)) ** (0.5 + (x - Math.floor(x)));
}

function renderPool(
  ctx: CanvasRenderingContext2D, pool: PoolComponent, view: ViewState, isSimulating: boolean, fallen?: BrokenSlab
): void {
  const w = (pool.side || 12) * view.zoom;
  const h = (pool.depth || 12) * view.zoom;
  const wallPx = Math.max(2, (pool.wallThickness || 1.5) * view.zoom);

  // Concrete structure
  ctx.fillStyle = '#8a8a84';
  ctx.fillRect(-w / 2, -h / 2, w, h);

  const innerW = w - wallPx * 2;
  const innerH = h - wallPx;            // open at the top: no lid
  const innerX = -innerW / 2;
  const innerY = -h / 2;

  // Contents: the same fluid/NCG colouring every other vessel uses (so steam,
  // air and hydrogen read the same here as in a tank), with the racks drawn
  // over it and the water then washed back over the racks so both are legible.
  const layers = pool.fluid ? getPhaseLayers(pool, pool.fluid, isSimulating) : { liquid: 0, froth: 0 };
  ctx.fillStyle = '#0b1418';
  ctx.fillRect(innerX, innerY, innerW, innerH);
  if (pool.fluid) {
    renderFluidWithNcg(ctx, pool.fluid, innerX, innerY, innerW, innerH, layers);
  }

  // Fuel racks standing on the floor, where the model puts them
  const rackBottom = pool.rackBottomElevation ?? 0.5;
  const rackH = (pool.rackHeight || 3.66) * view.zoom;
  const rackY = innerY + innerH - rackBottom * view.zoom - rackH;
  const rackW = innerW * 0.8;
  const rackX = -rackW / 2;
  if (rackH > 0 && rackY > innerY) {
    const rackK = (pool as { rackTemperature?: number }).rackTemperature
      ?? pool.fluid?.temperature ?? 300;
    const glow = incandescentIntensity(rackK);
    if (glow > 0.02) {
      // Halo: the glow's own light spilling onto its surroundings
      const c = incandescentColor({ r: 0, g: 0, b: 0 }, rackK);
      ctx.fillStyle = `rgba(${c.r}, ${c.g}, ${c.b}, ${(0.35 * glow).toFixed(3)})`;
      ctx.fillRect(rackX - 3, rackY - 3, rackW + 6, rackH + 6);
    }
    const sections = pool.rackSectionK ?? [rackK];
    const cells = Math.max(3, Math.min(16, Math.round(rackW / Math.max(4, view.zoom * 0.8))));
    sections.forEach((K, i) => {
      const rc = poolRackColor(K);
      ctx.fillStyle = `rgb(${rc.r}, ${rc.g}, ${rc.b})`;
      const top = rackY + rackH * (1 - (i + 1) / sections.length), high = rackY + rackH * (1 - i / sections.length) - top;
      const left = pool.rackSectionLeft?.[i] ?? 1;
      if (left > 0.999) { ctx.fillRect(rackX, top, rackW, high); return; }
      // Melting: every assembly gets thinner, some sooner than others
      for (let k = 0; k < cells; k++) {
        const wide = rackW / cells * assemblyWidth(left, k);
        ctx.fillRect(rackX + rackW * (k + 0.5) / cells - wide / 2, top, wide, high);
      }
    });
    // Assembly cells
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < cells; i++) {
      const x = rackX + (rackW * i) / cells;
      ctx.moveTo(x, rackY);
      ctx.lineTo(x, rackY + rackH);
    }
    ctx.stroke();
  }

  // The water washed back over the racks, and a bright surface line: the
  // level is the one number that matters here, so it has to be visible even
  // where the racks stand in front of it.
  const waterPx = innerH * layers.froth;
  if (waterPx > 0) {
    const hot = (pool.fluid?.temperature ?? 300) > 368;
    ctx.fillStyle = hot ? 'rgba(170, 205, 225, 0.45)' : 'rgba(25, 100, 200, 0.62)';
    ctx.fillRect(innerX, innerY + innerH - waterPx, innerW, waterPx);
    if (isSimulating) {
      drawBubbles(ctx, (a, z) => ({ x: innerX + a * innerW, y: innerY + innerH * (1 - z) }), innerW, innerH, layers, performance.now(), 0);
    }
    ctx.strokeStyle = 'rgba(190, 225, 245, 0.95)';
    ctx.lineWidth = Math.max(1, h * 0.006);
    ctx.beginPath();
    ctx.moveTo(innerX, innerY + innerH - waterPx);
    ctx.lineTo(innerX + innerW, innerY + innerH - waterPx);
    ctx.stroke();
  }

  // The walls over the fuel glow at their inside face, and light the room
  const overFuel = Math.max(0, rackY - innerY);
  const faceGlow = (K: number | undefined, x0: number, y0: number, x1: number, y1: number): void => {
    if (K === undefined || !(incandescentIntensity(K) > 0.005)) return;
    const c = incandescentColor({ r: 0, g: 0, b: 0 }, K), g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(${c.r}, ${c.g}, ${c.b}, 0.95)`);
    g.addColorStop(0.35, `rgba(${c.r}, ${c.g}, ${c.b}, ${(0.3 * incandescentIntensity(K)).toFixed(3)})`);
    g.addColorStop(1, `rgba(${c.r}, ${c.g}, ${c.b}, 0)`);
    ctx.fillStyle = g;
    ctx.fillRect(Math.min(x0, x1), y0 === y1 ? innerY : Math.min(y0, y1), x0 === x1 ? innerW : Math.abs(x1 - x0), y0 === y1 ? overFuel : Math.abs(y1 - y0));
  };
  const deep = 0.12 * innerW;
  if (isSimulating) {
    faceGlow(pool.wallFaceK, innerX, innerY, innerX + deep, innerY);
    faceGlow(pool.wallFaceK, innerX + innerW, innerY, innerX + innerW - deep, innerY);
    if (!fallen) faceGlow(pool.coverFaceK, innerX, innerY, innerX, innerY + deep);
  }

  // The cover, a slab across the rim
  const coverPx = (pool.coverThickness ?? 0) * view.zoom;
  if (coverPx > 0) {
    // (Fallen in, what is left of it lies on the walls)
    for (const [x, across] of fallen ? [[-w / 2, wallPx], [w / 2 - wallPx, wallPx]] : [[-w / 2, w]]) {
      ctx.fillStyle = '#97968f';
      ctx.fillRect(x, -h / 2 - coverPx, across, coverPx);
      ctx.strokeStyle = '#5c5c58';
      ctx.lineWidth = 1;
      ctx.strokeRect(x, -h / 2 - coverPx, across, coverPx);
    }
    if (fallen) drawTornSlab(ctx, fallen, m => m * view.zoom, z => -h / 2 - (z - fallen.bottom) * view.zoom, { r: 151, g: 150, b: 143 });
  }

  // Liner + rim
  ctx.strokeStyle = '#c9d2d6';
  ctx.lineWidth = Math.max(1, wallPx * 0.15);
  ctx.strokeRect(innerX, innerY, innerW, innerH);
  ctx.strokeStyle = '#5c5c58';
  ctx.lineWidth = 1;
  ctx.strokeRect(-w / 2, -h / 2, w, h);
}

function renderPipe(ctx: CanvasRenderingContext2D, pipe: PipeComponent, view: ViewState): void {
  const length = pipe.length * view.zoom;

  const wallThickness = drawnWallThickness(pipe, 0.01);

  const outerD = (pipe.diameter + wallThickness * 2) * view.zoom;
  const innerD = pipe.diameter * view.zoom;

  // Outer pipe (wall)
  const endHalo = beginHeatHalo(ctx, pipe.wallTemperature);
  ctx.fillStyle = hotColor(COLORS.steel, pipe.wallTemperature);
  ctx.fillRect(0, -outerD / 2, length, outerD);
  endHalo();

  // Inner pipe (fluid space)
  if (pipe.fluid) {
    // Pipes are well mixed: two-phase fluid is froth all the way up
    renderFluidWithNcg(ctx, pipe.fluid, 0, -innerD / 2, length, innerD,
      { liquid: pipe.fluid.phase === 'liquid' ? 1 : 0, froth: pipe.fluid.phase === 'vapor' ? 0 : 1 }, 3);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(0, -innerD / 2, length, innerD);
  }

  // Flow arrows if fluid is flowing
  if (pipe.fluid && Math.abs(pipe.fluid.flowRate) > 0.01) {
    renderFlowArrows(ctx, pipe, view);
  }

  // Pipe edges
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, -outerD / 2);
  ctx.lineTo(length, -outerD / 2);
  ctx.moveTo(0, outerD / 2);
  ctx.lineTo(length, outerD / 2);
  ctx.stroke();
}

function renderFlowArrows(ctx: CanvasRenderingContext2D, pipe: PipeComponent, view: ViewState): void {
  if (!pipe.fluid) return;

  const length = pipe.length * view.zoom;
  const innerD = (pipe.diameter - pipe.thickness * 2) * view.zoom;
  const flowRate = pipe.fluid.flowRate;

  // Arrow properties based on flow rate
  const arrowCount = Math.min(5, Math.max(1, Math.ceil(length / 50)));
  const arrowSize = Math.min(innerD * 0.6, 10);
  const direction = flowRate > 0 ? 1 : -1;

  // Animate arrows based on time (we'll add animation later)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';

  for (let i = 0; i < arrowCount; i++) {
    const x = (length / (arrowCount + 1)) * (i + 1);
    ctx.save();
    ctx.translate(x, 0);
    if (direction < 0) ctx.rotate(Math.PI);

    // Draw arrow
    ctx.beginPath();
    ctx.moveTo(arrowSize / 2, 0);
    ctx.lineTo(-arrowSize / 2, -arrowSize / 2);
    ctx.lineTo(-arrowSize / 4, 0);
    ctx.lineTo(-arrowSize / 2, arrowSize / 2);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
  }
}

function renderPump(ctx: CanvasRenderingContext2D, pump: PumpComponent, view: ViewState): void {
  // Upright motor-driven pump in profile view (like an RCP)
  // Suction nozzle on bottom, discharge on side, motor on top
  const d = pump.diameter * view.zoom;
  const scale = d * 1.3; // 30% bigger overall

  // Handle orientation. The pump always stands upright (suction below, motor
  // on top); orientation only picks which side the discharge faces:
  // - left-right: inlet bottom, outlet right (default)
  // - right-left: inlet bottom, outlet left (mirror horizontally)
  const orientation = (pump as any).orientation || 'left-right';

  ctx.save();

  if (orientation === 'right-left') {
    ctx.scale(-1, 1);  // Mirror horizontally
  }
  // left-right: no transform needed

  // Component dimensions (all relative to scale)
  const motorWidth = scale * 0.5;
  const motorHeight = scale * 0.9;
  const couplingHeight = scale * 0.15;
  const pumpCasingWidth = scale * 0.75;
  const pumpCasingHeight = scale * 0.5;
  const suctionNozzleHeight = scale * 0.35; // Tapered section below casing
  const pipeSize = scale * 0.22;
  const inletPipeSize = scale * 0.28; // Slightly larger suction pipe

  // Calculate total height and vertical positions
  // Layout from top to bottom: motor, coupling, pump casing, suction nozzle, inlet pipe
  const totalHeight = motorHeight + couplingHeight + pumpCasingHeight + suctionNozzleHeight;
  const motorTop = -totalHeight / 2;
  const motorBottom = motorTop + motorHeight;
  const couplingBottom = motorBottom + couplingHeight;
  const casingBottom = couplingBottom + pumpCasingHeight;
  const nozzleBottom = casingBottom + suctionNozzleHeight;

  const steelColor = hotColor(pump.running ? COLORS.steel : COLORS.steelDark, pump.wallTemperature);
  const highlightColor = pump.running ? COLORS.steelHighlight : COLORS.steel;

  // === INLET PIPE (vertical, from bottom of suction nozzle) ===
  const inletLength = scale * 0.3;
  ctx.fillStyle = steelColor;
  ctx.fillRect(-inletPipeSize / 2, nozzleBottom, inletPipeSize, inletLength);
  // Flange at inlet end
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-inletPipeSize * 0.7, nozzleBottom + inletLength - scale * 0.05, inletPipeSize * 1.4, scale * 0.05);

  // Where the outlet leaves, whatever stands over it
  const outletY = couplingBottom + pumpCasingHeight * 0.35;
  const outletLength = scale * 0.45;
  // Volute bulge width for outlet position
  const voluteBulge = scale * 0.18;
  const couplingWidth = motorWidth * 0.7;

  if (pump.pumpType === 'electromagnetic') {
    // A duct up through two stacks of coils in their iron, its outlet between them
    const outEnd = pumpCasingWidth / 2 + voluteBulge + outletLength;
    ctx.fillStyle = steelColor;
    ctx.fillRect(-inletPipeSize / 2, motorTop - scale * 0.06, inletPipeSize, nozzleBottom - motorTop + scale * 0.06);
    ctx.fillRect(0, outletY - pipeSize / 2, outEnd, pipeSize);
    ctx.fillStyle = COLORS.steelDark;
    ctx.fillRect(-inletPipeSize * 0.7, motorTop - scale * 0.06, inletPipeSize * 1.4, scale * 0.05);
    ctx.fillRect(outEnd - scale * 0.05, outletY - pipeSize * 0.7, scale * 0.05, pipeSize * 1.4);
    const half = scale * 0.36, room = pipeSize * 0.75;
    for (const [top, bottom] of [[motorTop, outletY - room], [outletY + room, nozzleBottom]]) {
      const coils = Math.round((bottom - top) / (scale * 0.15)), pitch = (bottom - top) / coils;
      ctx.fillStyle = COLORS.steelDark;
      ctx.fillRect(-half, top, 2 * half, bottom - top);
      ctx.fillStyle = pump.running ? '#b87333' : '#7a5230';
      for (let i = 0; i < coils; i++) ctx.fillRect(-half * 0.86, top + (i + 0.2) * pitch, 2 * half * 0.86, pitch * 0.6);
      ctx.strokeStyle = highlightColor;
      ctx.lineWidth = 2;
      ctx.strokeRect(-half, top, 2 * half, bottom - top);
    }
  } else {
  // === SUCTION NOZZLE (tapered from casing to inlet pipe) ===
  ctx.fillStyle = steelColor;
  ctx.beginPath();
  // Start at bottom of casing (wider)
  ctx.moveTo(-pumpCasingWidth / 2, casingBottom);
  // Taper down to inlet pipe width
  ctx.lineTo(-inletPipeSize / 2, nozzleBottom);
  ctx.lineTo(inletPipeSize / 2, nozzleBottom);
  ctx.lineTo(pumpCasingWidth / 2, casingBottom);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = highlightColor;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Nozzle detail lines (taper rings)
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.2)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const t = i / 4;
    const y = casingBottom + suctionNozzleHeight * t;
    const w = pumpCasingWidth / 2 * (1 - t) + inletPipeSize / 2 * t;
    ctx.beginPath();
    ctx.moveTo(-w, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // === OUTLET PIPE (horizontal, from right side of casing) ===
  ctx.fillStyle = steelColor;
  ctx.fillRect(pumpCasingWidth / 2 + voluteBulge - pipeSize / 4, outletY - pipeSize / 2, outletLength, pipeSize);
  // Flange at outlet end
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(pumpCasingWidth / 2 + voluteBulge + outletLength - scale * 0.05, outletY - pipeSize * 0.7, scale * 0.05, pipeSize * 1.4);

  // === PUMP CASING (volute shape with pronounced bulge) ===
  ctx.fillStyle = steelColor;
  ctx.beginPath();
  const casingR = pumpCasingHeight * 0.15;

  // Start at top-left, go clockwise
  ctx.moveTo(-pumpCasingWidth / 2 + casingR, couplingBottom);
  ctx.lineTo(pumpCasingWidth / 2 - casingR, couplingBottom);
  ctx.arc(pumpCasingWidth / 2 - casingR, couplingBottom + casingR, casingR, -Math.PI / 2, 0);

  // Right side with pronounced volute bulge (spiral collector)
  ctx.lineTo(pumpCasingWidth / 2, couplingBottom + pumpCasingHeight * 0.15);
  // Bulge out for volute - more pronounced curve
  ctx.bezierCurveTo(
    pumpCasingWidth / 2 + voluteBulge * 0.5, couplingBottom + pumpCasingHeight * 0.2,
    pumpCasingWidth / 2 + voluteBulge, couplingBottom + pumpCasingHeight * 0.35,
    pumpCasingWidth / 2 + voluteBulge, outletY
  );
  // Continue bulge down and back
  ctx.bezierCurveTo(
    pumpCasingWidth / 2 + voluteBulge, couplingBottom + pumpCasingHeight * 0.6,
    pumpCasingWidth / 2 + voluteBulge * 0.3, couplingBottom + pumpCasingHeight * 0.85,
    pumpCasingWidth / 2, casingBottom - casingR
  );

  ctx.arc(pumpCasingWidth / 2 - casingR, casingBottom - casingR, casingR, 0, Math.PI / 2);
  ctx.lineTo(-pumpCasingWidth / 2 + casingR, casingBottom);
  ctx.arc(-pumpCasingWidth / 2 + casingR, casingBottom - casingR, casingR, Math.PI / 2, Math.PI);
  ctx.lineTo(-pumpCasingWidth / 2, couplingBottom + casingR);
  ctx.arc(-pumpCasingWidth / 2 + casingR, couplingBottom + casingR, casingR, Math.PI, Math.PI * 1.5);
  ctx.closePath();
  ctx.fill();

  // Casing outline
  ctx.strokeStyle = highlightColor;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Casing detail - impeller eye suggestion (circle in center)
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, couplingBottom + pumpCasingHeight * 0.5, pumpCasingHeight * 0.25, 0, Math.PI * 2);
  ctx.stroke();

  // === COUPLING HOUSING ===
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-couplingWidth / 2, motorBottom, couplingWidth, couplingHeight);
  ctx.strokeStyle = highlightColor;
  ctx.lineWidth = 1;
  ctx.strokeRect(-couplingWidth / 2, motorBottom, couplingWidth, couplingHeight);

  // === MOTOR ===
  // Motor body (cylindrical, shown as rectangle in profile)
  ctx.fillStyle = steelColor;
  ctx.fillRect(-motorWidth / 2, motorTop, motorWidth, motorHeight);

  // Motor outline
  ctx.strokeStyle = highlightColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(-motorWidth / 2, motorTop, motorWidth, motorHeight);

  // Motor cooling fins (horizontal lines on the sides)
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
  ctx.lineWidth = 1;
  const finSpacing = motorHeight / 12;
  for (let i = 1; i < 12; i++) {
    const finY = motorTop + i * finSpacing;
    // Left side fins
    ctx.beginPath();
    ctx.moveTo(-motorWidth / 2, finY);
    ctx.lineTo(-motorWidth / 2 - scale * 0.04, finY);
    ctx.stroke();
    // Right side fins
    ctx.beginPath();
    ctx.moveTo(motorWidth / 2, finY);
    ctx.lineTo(motorWidth / 2 + scale * 0.04, finY);
    ctx.stroke();
  }

  // Motor end cap (top)
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-motorWidth / 2, motorTop, motorWidth, scale * 0.06);
  ctx.strokeStyle = highlightColor;
  ctx.lineWidth = 1;
  ctx.strokeRect(-motorWidth / 2, motorTop, motorWidth, scale * 0.06);

  // Motor nameplate/label area
  ctx.fillStyle = 'rgba(40, 50, 60, 0.8)';
  const labelWidth = motorWidth * 0.6;
  const labelHeight = motorHeight * 0.15;
  const labelY = motorTop + motorHeight * 0.35;
  ctx.fillRect(-labelWidth / 2, labelY, labelWidth, labelHeight);
  }

  // === RUNNING INDICATOR ===
  if (pump.running) {
    // Ring color = position on the pump curve, synced from the sim as
    // opFlowFraction (flow / rated flow, speed-normalized):
    //   ~0   -> red    (deadhead: no flow, all head)
    //   ~1   -> green  (near the rated point)
    //   ~2.2 -> blue   (runout: max flow, no head)
    // No sim data (construction mode) keeps the plain green ring.
    const q = (pump as unknown as { opFlowFraction?: number }).opFlowFraction;
    let ringColor = COLORS.safe;
    if (q !== undefined && isFinite(q)) {
      const hue = q <= 1
        ? 120 * Math.max(0, Math.min(1, q))        // red (0) -> green (120)
        : 120 + 100 * Math.min(1, (q - 1) / 1.24); // green -> blue (220) toward runout
      ringColor = `hsl(${hue.toFixed(0)}, 85%, 55%)`;
    }
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 3;
    const coils = pump.pumpType === 'electromagnetic', ringWidth = coils ? scale * 0.72 : motorWidth;
    ctx.strokeRect(-ringWidth / 2 - 3, motorTop - 3, ringWidth + 6, motorHeight + couplingHeight + 6);

    // Animated-looking motion lines near coupling
    ctx.strokeStyle = 'rgba(100, 220, 100, 0.4)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, motorBottom + couplingHeight / 2, couplingWidth / 2 + 5, 0, Math.PI, true);
    if (!coils) ctx.stroke();
  }

  // === FLOW DIRECTION ARROW ===
  // Arrow shows flow from bottom inlet, up through pump, out the side
  const arrowStartY = nozzleBottom + inletLength * 0.7;
  const arrowEndX = pumpCasingWidth / 2 + voluteBulge + outletLength * 0.8;
  const arrowWidth = scale * 0.1;
  const arrowHeadLen = scale * 0.12;

  // Arrow color
  if (pump.running) {
    ctx.fillStyle = 'rgba(100, 220, 100, 0.9)';
    ctx.strokeStyle = 'rgba(50, 150, 50, 1)';
  } else {
    ctx.fillStyle = 'rgba(150, 150, 150, 0.5)';
    ctx.strokeStyle = 'rgba(100, 100, 100, 0.6)';
  }

  // Draw curved arrow following flow path (up and out)
  ctx.lineWidth = arrowWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Arrow shaft (curved path: up from inlet, curve to outlet)
  ctx.beginPath();
  ctx.moveTo(0, arrowStartY);
  ctx.lineTo(0, couplingBottom + pumpCasingHeight * 0.5);
  // Curve toward outlet
  ctx.quadraticCurveTo(
    pumpCasingWidth * 0.3, couplingBottom + pumpCasingHeight * 0.4,
    arrowEndX - arrowHeadLen, outletY
  );
  ctx.stroke();

  // Arrow head
  ctx.beginPath();
  ctx.moveTo(arrowEndX, outletY);
  ctx.lineTo(arrowEndX - arrowHeadLen, outletY - arrowWidth * 1.2);
  ctx.lineTo(arrowEndX - arrowHeadLen * 0.6, outletY);
  ctx.lineTo(arrowEndX - arrowHeadLen, outletY + arrowWidth * 1.2);
  ctx.closePath();
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.restore();  // Restore from horizontal mirror transform
}

function renderVessel(ctx: CanvasRenderingContext2D, vessel: VesselComponent, view: ViewState, isSimulating: boolean = false, plantState?: PlantState): void {
  const innerR = (vessel.innerDiameter / 2) * view.zoom;

  const wallThickness = drawnWallThickness(vessel, 0.2);

  const outerR = innerR + wallThickness * view.zoom;
  const h = vessel.height * view.zoom;

  // Draw the vessel shell as a single continuous path (no dome transition lines)
  ctx.fillStyle = hotColor(COLORS.steel, vessel.wallTemperature);
  ctx.beginPath();

  if (vessel.hasDome && vessel.hasBottom) {
    // Full vessel with both domes - draw as single continuous path
    ctx.moveTo(-outerR, h / 2 - outerR);
    ctx.lineTo(-outerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, outerR, Math.PI, 0, false);
    ctx.lineTo(outerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, outerR, 0, Math.PI, false);
    ctx.closePath();
  } else if (vessel.hasDome) {
    // Dome on top only
    ctx.moveTo(-outerR, h / 2);
    ctx.lineTo(-outerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, outerR, Math.PI, 0, false);
    ctx.lineTo(outerR, h / 2);
    ctx.closePath();
  } else if (vessel.hasBottom) {
    // Dome on bottom only
    ctx.moveTo(-outerR, -h / 2);
    ctx.lineTo(-outerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, outerR, 0, Math.PI, false);
    ctx.lineTo(outerR, -h / 2);
    ctx.closePath();
  } else {
    // No domes - just a cylinder
    ctx.rect(-outerR, -h / 2, outerR * 2, h);
  }
  { const endHalo = beginHeatHalo(ctx, vessel.wallTemperature); ctx.fill(); endHalo(); }

  // Inner cavity with fluid - also as single path
  ctx.save();
  ctx.beginPath();

  if (vessel.hasDome && vessel.hasBottom) {
    ctx.moveTo(-innerR, h / 2 - outerR);
    ctx.lineTo(-innerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, innerR, Math.PI, 0, false);
    ctx.lineTo(innerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, innerR, 0, Math.PI, false);
    ctx.closePath();
  } else if (vessel.hasDome) {
    const wallT = wallThickness * view.zoom;
    ctx.moveTo(-innerR, h / 2 - wallT);
    ctx.lineTo(-innerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, innerR, Math.PI, 0, false);
    ctx.lineTo(innerR, h / 2 - wallT);
    ctx.closePath();
  } else if (vessel.hasBottom) {
    const wallT = wallThickness * view.zoom;
    ctx.moveTo(-innerR, -h / 2 + wallT);
    ctx.lineTo(-innerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, innerR, 0, Math.PI, false);
    ctx.lineTo(innerR, -h / 2 + wallT);
    ctx.closePath();
  } else {
    const wallT = wallThickness * view.zoom;
    ctx.rect(-innerR, -h / 2 + wallT, innerR * 2, h - wallT * 2);
  }
  ctx.clip();

  // Fill with fluid color - stratified for two-phase (like pressurizers)
  if (vessel.fluid) {
    const layers = getPhaseLayers(vessel, vessel.fluid, isSimulating);
    renderFluidWithNcg(ctx, vessel.fluid, -innerR, -h / 2, innerR * 2, h, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(-innerR, -h / 2, innerR * 2, h);
  }

  ctx.restore();

  // A pebble core standing in the tank: the tank itself carries its design
  const tankCore = vessel as unknown as CoreBarrelComponent;
  if (tankCore.fuelForm === 'pebbles') {
    const { diameter, activeHeight } = coreCylinder(vessel);
    const aboveBase = tankCore.coreBottomElevation ?? 0.5;
    renderCore(ctx, tankCore, vessel, view, getFuelColor(vessel.fuelTemperature ?? 600), {
      diameter, height: activeHeight, top: h / 2 - (aboveBase + activeHeight) * view.zoom,
      aboveBase, floor: wallThickness,
    }, plantState);
  } else if (vessel.fuelRodCount && vessel.fuelRodCount > 0) {
    // Fuel rods and control rods (if this is a reactor vessel with fuel)
    const fuelTemp = vessel.fuelTemperature ?? 600; // Default to warm if not set
    const fuelColor = getFuelColor(fuelTemp);

    // Calculate inner cavity dimensions
    const domeOffset = vessel.hasDome ? outerR : 0;
    const bottomOffset = vessel.hasBottom ? outerR : 0;
    const innerCylinderH = h - domeOffset - bottomOffset - vessel.wallThickness * view.zoom * 2;
    const innerTop = -h / 2 + domeOffset + vessel.wallThickness * view.zoom;

    // Where the simulation has the fuel, for a core that states its size;
    // else in the lower portion of the vessel, 60% of its inner height
    const stated = (vessel as { coreDiameter?: number }).coreDiameter !== undefined ? coreCylinder(vessel) : undefined;
    const coreHeight = stated ? stated.activeHeight * view.zoom : innerCylinderH * 0.6;
    const coreTop = stated
      ? h / 2 - ((vessel as { coreBottomElevation?: number }).coreBottomElevation ?? 0.5) * view.zoom - coreHeight
      : innerTop + innerCylinderH * 0.2;
    const coreWidth = stated ? stated.diameter * view.zoom : innerR * 1.6;

    const rodCount = vessel.fuelRodCount;
    const rodSpacing = coreWidth / (rodCount + 1);
    const rodWidth = Math.max(2, Math.min(rodSpacing * 0.6, 6)); // 2-6 pixels wide

    // Draw each fuel rod as a vertical bar
    for (let i = 0; i < rodCount; i++) {
      const rodX = -coreWidth / 2 + rodSpacing * (i + 1);

      // Fuel rod cladding (thin outline)
      ctx.fillStyle = COLORS.steelDark;
      ctx.fillRect(rodX - rodWidth / 2 - 1, coreTop, rodWidth + 2, coreHeight);

      // Fuel pellet (colored by temperature)
      ctx.fillStyle = fuelColor;
      ctx.fillRect(rodX - rodWidth / 2, coreTop + 1, rodWidth, coreHeight - 2);
    }

    // Draw control rods (black bars between fuel rods)
    // Control rods are always full length, and extend above the core when withdrawn
    const controlRodCount = vessel.controlRodCount ?? 0;
    if (controlRodCount > 0) {
      const controlRodPosition = vessel.controlRodPosition ?? 0.5;
      // 0 = fully inserted (rod inside core), 1 = fully withdrawn (rod above core)
      // Control rod length is always the same as core height
      const controlRodLength = coreHeight;
      // The top of the rod moves up as it's withdrawn
      const rodTopOffset = coreHeight * controlRodPosition;
      const rodTop = coreTop - rodTopOffset;

      // Control rods are positioned between fuel rods
      const controlRodWidth = rodWidth * 0.8;
      const fuelRodPositions: number[] = [];
      for (let i = 0; i < rodCount; i++) {
        fuelRodPositions.push(-coreWidth / 2 + rodSpacing * (i + 1));
      }

      // Place control rods evenly distributed between fuel rods
      for (let i = 0; i < controlRodCount; i++) {
        const fuelIndex = Math.floor((i + 1) * (rodCount - 1) / (controlRodCount + 1));
        const crX = (fuelRodPositions[fuelIndex] + fuelRodPositions[fuelIndex + 1]) / 2;

        ctx.fillStyle = '#333';
        ctx.fillRect(crX - controlRodWidth / 2 - 1, rodTop, controlRodWidth + 2, controlRodLength);
        ctx.fillStyle = '#111';
        ctx.fillRect(crX - controlRodWidth / 2, rodTop + 1, controlRodWidth, controlRodLength - 2);
      }
    }
  }

  // Vessel outline - single continuous path (no dome transition lines)
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();

  if (vessel.hasDome && vessel.hasBottom) {
    ctx.moveTo(-outerR, h / 2 - outerR);
    ctx.lineTo(-outerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, outerR, Math.PI, 0, false);
    ctx.lineTo(outerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, outerR, 0, Math.PI, false);
  } else if (vessel.hasDome) {
    ctx.moveTo(-outerR, h / 2);
    ctx.lineTo(-outerR, -h / 2 + outerR);
    ctx.arc(0, -h / 2 + outerR, outerR, Math.PI, 0, false);
    ctx.lineTo(outerR, h / 2);
  } else if (vessel.hasBottom) {
    ctx.moveTo(-outerR, -h / 2);
    ctx.lineTo(-outerR, h / 2 - outerR);
    ctx.arc(0, h / 2 - outerR, outerR, 0, Math.PI, false);
    ctx.lineTo(outerR, -h / 2);
  } else {
    ctx.rect(-outerR, -h / 2, outerR * 2, h);
  }

  ctx.closePath();
  ctx.stroke();

  // Thermal power readout for standalone cores built as bare vessels
  // (fuel occupies the middle of the vessel; label over its center)
  renderCorePowerLabel(ctx, [vessel.id], 0, view);
}

/**
 * Draw the reactor thermal power over the center of the fuel region, for the
 * component that hosts the linked neutronics core: bold white text inside a
 * red outline with a red flare/glow so it reads against the fuel rods.
 * (Percent of rated power lives in the selection dialog.)
 */
/** The core power readout's text, as drawn (the sprite cache keys on it). */
export function formatCorePowerLabel(thermalPowerW: number): string {
  const mw = thermalPowerW / 1e6;
  return `${mw >= 100 ? mw.toFixed(0) : mw.toPrecision(3)} MWt`;
}

function renderCorePowerLabel(
  ctx: CanvasRenderingContext2D,
  coreIds: (string | undefined)[],
  y: number,
  view: ViewState
): void {
  const rp = getReactorPowerState();
  if (!rp.coreId || !coreIds.includes(rp.coreId)) return;

  drawCorePowerLabel(ctx, rp.thermalPower, 0, y, view.zoom / 50);
}

/** The core power readout, centred on a point; `rawScale` as readoutScale takes it. */
export function drawCorePowerLabel(ctx: CanvasRenderingContext2D, thermalPowerW: number, x: number, y: number, rawScale: number): void {
  const label = formatCorePowerLabel(thermalPowerW);
  const fontSize = 17 * readoutScale(rawScale);
  ctx.save();
  ctx.font = `bold ${fontSize}px monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Red flare behind the text: a wide translucent stroke under a tight
  // solid one. (A shadowBlur glow costs a Gaussian pass per draw.)
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(255, 45, 0, 0.45)';
  ctx.lineWidth = fontSize * 0.7;
  ctx.strokeText(label, x, y);
  ctx.strokeStyle = '#e02010';
  ctx.lineWidth = fontSize / 5;
  ctx.strokeText(label, x, y);
  // Crisp white text on top
  ctx.fillStyle = '#fff';
  ctx.fillText(label, x, y);
  ctx.restore();
}

/**
 * A core at its real size: the reflector, the pebble bed or rod lattice, and
 * the control rods. `core` is the component that has the core's design, which
 * is a reactor's barrel or the tank the core stands in; `vessel` is what
 * encloses it, and where an old design keeps the fuel's fields. `at` places
 * the active core: `top` is its top edge (px, from the vessel's centre),
 * `aboveBase` its bottom and `floor` the inside of the vessel's own bottom
 * (m above the vessel's base).
 */
function renderCore(
  ctx: CanvasRenderingContext2D, core: CoreBarrelComponent | undefined,
  vessel: ReactorVesselComponent | VesselComponent, view: ViewState, fuelColor: string,
  at: { diameter: number; height: number; top: number; aboveBase: number; floor: number }, plantState?: PlantState,
): void {
  const { diameter: coreDiameterWorld, height: coreHeightWorld, top: coreTop } = at;
  const coreRadiusPx = (coreDiameterWorld / 2) * view.zoom;
  const coreHeightPx = coreHeightWorld * view.zoom;
  const fuelForm = core?.fuelForm ?? (vessel as any).fuelForm ?? 'rods';
  let rodWidthPx = Math.max(4, coreRadiusPx * 0.05);

  // Graphite reflector. coreReflectorGeometry grows the active core by
  // reflectorThickness in every direction, so what it models is that grown
  // cylinder with the core cut out of it - drawn here as the grown block,
  // with the fuel painted over the middle of it below. It is hundreds of
  // tonnes of graphite and the conduction path out to the vessel wall when
  // forced cooling is gone, so a core that has one should show it.
  const reflectorThicknessWorld = core?.reflectorThickness ?? 0;
  const reflectorThicknessPx = reflectorThicknessWorld * view.zoom;
  // A pebble bed's heap, hopper and chute, the chute running down to the
  // pipe that carries it on, else to the inside of the vessel's bottom
  // (pebble-bed-shape.ts)
  const chute = core && plantState ? chuteUnderBed(core, plantState.connections, plantState.components) : undefined;
  const pebbleDiameterWorld = (core?.pebbleDiameter ?? 60) / 1000;
  const bed = fuelForm === 'pebbles'
    ? pebbleBedShape(coreDiameterWorld / 2, coreHeightWorld, pebbleDiameterWorld,
        (chute ? chute.top - (vessel.elevation ?? 0) : at.floor) - at.aboveBase,
        chute?.pipe.diameter)
    : undefined;
  const bedBaseY = coreTop + coreHeightPx;
  if (reflectorThicknessPx > 0) {
    ctx.save();
    if (bed) {
      // The block is hollow where the pebbles are and in the gas space over
      // the heap: what the barrel holds shows there, above a bed that has
      // drained too
      ctx.beginPath();
      ctx.rect(-coreRadiusPx - reflectorThicknessPx, coreTop - reflectorThicknessPx,
        (coreRadiusPx + reflectorThicknessPx) * 2, coreHeightPx + 2 * reflectorThicknessPx);
      pebbleSpacePath(ctx, bed, bedBaseY, view.zoom,
        Math.max(coreTop - reflectorThicknessPx, bedBaseY - (bed.apex + 2 * pebbleDiameterWorld) * view.zoom));
      ctx.clip('evenodd');
    }
    ctx.fillStyle = COLORS.graphite;
    ctx.fillRect(
      -coreRadiusPx - reflectorThicknessPx,
      coreTop - reflectorThicknessPx,
      (coreRadiusPx + reflectorThicknessPx) * 2,
      coreHeightPx + 2 * reflectorThicknessPx,
    );
    ctx.restore();
  }

  // Control rods go on top of the fuel, drawn by a closure only so the
  // declaration can sit next to the reflector geometry it depends on.
  const drawControlRods = () => {
    // Control rod properties are on core barrel (new) or vessel (legacy)
    const controlRodCount = core?.controlRodCount ?? (vessel as any).controlRodCount ?? 0;
    if (controlRodCount <= 0) return;

    const controlRodPosition = core?.controlRodPosition ?? (vessel as any).controlRodPosition ?? 0.5;
    // 0 = fully inserted (rod inside core), 1 = fully withdrawn (rod above
    // core). Control rod length is always the same as core height, and the
    // top of the rod moves up as it is withdrawn.
    const controlRodLength = coreHeightPx;
    const rodTop = coreTop - coreHeightPx * controlRodPosition;

    // Rod x-positions: pebble-bed rods sit on a ring of channels in the side
    // reflector, so the front view projects each to x = r cos(theta), with
    // theta spanning half a turn to cover every distinct projected position
    // (a channel at +theta and its mirror land on the same x). Drawn at the
    // real absorber diameter, the projection leaves the bed visible between
    // the rods - the channels bunch up at the RIM, where they are allowed to
    // overlap, and spread out across the middle. Rod-lattice banks instead
    // spread evenly across the core width.
    const crPositions: number[] = [];
    if (fuelForm === 'pebbles') {
      const ringRadiusWorld = core?.controlRodRingDiameter !== undefined
        ? core.controlRodRingDiameter / 2
        : coreDiameterWorld / 2 + reflectorThicknessWorld / 2;
      const ringRadiusPx = ringRadiusWorld * view.zoom;
      for (let i = 0; i < controlRodCount; i++) {
        crPositions.push(ringRadiusPx * Math.cos((i + 0.5) * Math.PI / controlRodCount));
      }
    } else {
      const controlRodSpacing = (coreRadiusPx * 2 * 0.8) / (controlRodCount + 1);
      for (let i = 0; i < controlRodCount; i++) {
        crPositions.push(-coreRadiusPx * 0.8 + controlRodSpacing * (i + 1));
      }
    }

    // Width. A reflector ring has no neighbouring fuel to match, so it is
    // drawn at the real absorber diameter and is allowed to overlap where
    // the projection crowds the rim - that crowding is real. A lattice bank
    // instead matches the lattice it sits in, which is itself inflated for
    // visibility, or it would be a fraction of a pixel beside 4px fuel rods.
    // 130 mm is HTGR-scale generic; set controlRodDiameter for a real core.
    const controlRodWidth = fuelForm === 'pebbles'
      ? ((core?.controlRodDiameter ?? 130) / 1000) * view.zoom
      : rodWidthPx * 1.2;
    // Cladding thickness as a fraction of the bar, never a fixed pixel, so
    // it cannot swallow the gap between thin bars.
    const claddingPx = controlRodWidth * 0.12;

    for (const crX of crPositions) {
      // Cladding is the rod's outer skin, so it goes INSIDE controlRodWidth
      // and the absorber sits within it - drawing the skin outside instead
      // made every rod 24% wider than the diameter asked for. Steel, not the
      // old near-black #333: a withdrawn rod sits inside the top reflector,
      // and a dark rim on dark graphite is invisible.
      ctx.fillStyle = COLORS.steel;
      ctx.fillRect(crX - controlRodWidth / 2, rodTop, controlRodWidth, controlRodLength);
      ctx.fillStyle = '#111';
      ctx.fillRect(
        crX - controlRodWidth / 2 + claddingPx,
        rodTop + claddingPx,
        controlRodWidth - 2 * claddingPx,
        controlRodLength - 2 * claddingPx,
      );
    }
  };

  if (bed) {
    // Packed bed of graphite TRISO pebbles - no rod lattice to draw. A bed
    // that has spilled is drawn with its surface fallen, so the core does
    // not read as full while the model has it draining onto the floor.
    // The chute's own pipe goes in first, its wall showing either side.
    const chuteWallPx = Math.max(1, 0.1 * bed.chuteRadius * view.zoom);
    const chuteR = bed.chuteRadius * view.zoom;
    const chuteTopY = bedBaseY - bed.hopperBottom * view.zoom;
    const chuteLengthPx = (bed.hopperBottom - bed.chuteBottom) * view.zoom;
    ctx.fillStyle = COLORS.steelDark;
    ctx.fillRect(-chuteR - chuteWallPx, chuteTopY, chuteWallPx, chuteLengthPx);
    ctx.fillRect(chuteR, chuteTopY, chuteWallPx, chuteLengthPx);
    renderPebbleBed(ctx, bed, bedBaseY, fuelColor, pebbleDiameterWorld,
      view.zoom, core?.bedFillFraction ?? 1, chute ? chuteVolume(chute.pipe) : 0);
  } else {
    // Calculate grid dimensions based on rod pitch
    const rodPitchMm = (core as any)?.rodPitch ?? (vessel as any).rodPitch ?? 12.6;
    const rodPitchWorld = rodPitchMm / 1000; // Convert mm to m
    const rodPitchPx = rodPitchWorld * view.zoom;

    // Rod diameter (typically ~9.5mm for PWR fuel rods)
    const rodDiameterMm = (core as any)?.rodDiameter ?? (vessel as any).rodDiameter ?? 9.5;
    const rodDiameterWorld = rodDiameterMm / 1000;

    // Calculate the ratio of rod diameter to pitch (typically ~0.75)
    const rodToPitchRatio = rodDiameterWorld / rodPitchWorld;

    // For visibility: rods need to be at least 4px wide with at least 2px gap between them
    const minRodWidthPx = 4;
    const minGapPx = 2;
    const minPitchPx = minRodWidthPx + minGapPx;

    // Calculate skip factor to ensure minimum pitch
    let skipFactor = 1;
    if (rodPitchPx < minPitchPx) {
      skipFactor = Math.ceil(minPitchPx / rodPitchPx);
    }

    // Effective display pitch (in pixels)
    const displayPitchPx = rodPitchPx * skipFactor;

    // Rod width maintains the ratio to pitch, but ensure minimum gap
    // Gap = pitch - rod width, so rod width = pitch * ratio
    // But we also need gap >= minGapPx, so rod width <= pitch - minGapPx
    const proportionalRodWidth = displayPitchPx * rodToPitchRatio;
    const maxRodWidthForGap = displayPitchPx - minGapPx;
    rodWidthPx = Math.min(proportionalRodWidth, maxRodWidthForGap);

    // How many rods we'll actually display across the diameter
    const displayPitchWorld = rodPitchWorld * skipFactor;
    const displayRodsAcross = Math.floor(coreDiameterWorld / displayPitchWorld);

    // Generate symmetrical rod positions within circular boundary
    const rodPositions: number[] = [];
    const halfGrid = displayRodsAcross / 2;

    for (let col = 0; col < displayRodsAcross; col++) {
      // X position in pixels (centered)
      const xOffset = (col - halfGrid + 0.5) * displayPitchPx;

      // Check if this position is within the circular core boundary
      const xWorld = (col - halfGrid + 0.5) * displayPitchWorld;
      const distFromCenter = Math.abs(xWorld);

      if (distFromCenter < coreDiameterWorld / 2 - displayPitchWorld * 0.3) {
        rodPositions.push(xOffset);
      }
    }

    // Draw each fuel rod as a vertical bar
    for (const rodX of rodPositions) {
      // Fuel rod cladding
      ctx.fillStyle = COLORS.steelDark;
      ctx.fillRect(rodX - rodWidthPx / 2 - 1, coreTop, rodWidthPx + 2, coreHeightPx);

      // Fuel pellet
      ctx.fillStyle = fuelColor;
      ctx.fillRect(rodX - rodWidthPx / 2, coreTop + 1, rodWidthPx, coreHeightPx - 2);
    }
  }

  drawControlRods();
}

function renderReactorVessel(ctx: CanvasRenderingContext2D, vessel: ReactorVesselComponent, view: ViewState, connections?: Connection[], isSimulating: boolean = false, plantState?: PlantState): void {
  const innerR = (vessel.innerDiameter / 2) * view.zoom;
  const outerR = innerR + vessel.wallThickness * view.zoom;
  const h = vessel.height * view.zoom;

  // Barrel dimensions
  const barrelOuterR = (vessel.barrelDiameter / 2 + vessel.barrelThickness / 2) * view.zoom;
  const barrelInnerR = (vessel.barrelDiameter / 2) * view.zoom;

  // Barrel ends, measured from the inner dome surface at the barrel's outer
  // radius (reactor-geometry.ts - shared with whatever places the core-barrel
  // component, so its ports land on these ends). Screen y runs downward from
  // the vessel's centre.
  const barrelExtent = reactorBarrelExtent(vessel);
  const effectiveBottomY = vessel.height / 2 - barrelExtent.bottom;
  const effectiveTopY = vessel.height / 2 - barrelExtent.top;
  const barrelBottomY = effectiveBottomY * view.zoom;
  const barrelTopY = effectiveTopY * view.zoom;
  const barrelHeight = barrelBottomY - barrelTopY;

  // Draw the vessel shell as a single continuous path (no dome transition lines)
  ctx.fillStyle = hotColor(COLORS.steel, vessel.wallTemperature);
  ctx.beginPath();

  // Start at bottom-left of cylinder, draw outer path clockwise
  const domeR = outerR; // Dome radius equals outer radius (hemispherical)

  // Left side going up
  ctx.moveTo(-outerR, h / 2 - domeR);
  ctx.lineTo(-outerR, -h / 2 + domeR);

  // Top dome (arc from left to right)
  ctx.arc(0, -h / 2 + domeR, domeR, Math.PI, 0, false);

  // Right side going down
  ctx.lineTo(outerR, h / 2 - domeR);

  // Bottom dome (arc from right to left)
  ctx.arc(0, h / 2 - domeR, domeR, 0, Math.PI, false);

  ctx.closePath();
  { const endHalo = beginHeatHalo(ctx, vessel.wallTemperature); ctx.fill(); endHalo(); }

  // Now draw the inner cavity (hollow it out)
  // Inner cavity with fluid - drawn as a single path
  const innerDomeR = innerR;
  const cavityTop = -h / 2 + domeR + vessel.wallThickness * view.zoom;
  const cavityBottom = h / 2 - domeR - vessel.wallThickness * view.zoom;

  // Draw fluid in cavity (outside the barrel - downcomer region)
  ctx.save();

  // Create clipping path for the inner cavity (excludes barrel region)
  ctx.beginPath();

  // Outer boundary of cavity (inside vessel wall)
  ctx.moveTo(-innerR, cavityBottom);
  ctx.lineTo(-innerR, cavityTop);
  ctx.arc(0, -h / 2 + domeR, innerDomeR, Math.PI, 0, false);
  ctx.lineTo(innerR, cavityBottom);
  ctx.arc(0, h / 2 - domeR, innerDomeR, 0, Math.PI, false);
  ctx.closePath();

  // Cut out the barrel region (counterclockwise to subtract)
  ctx.moveTo(barrelOuterR, barrelTopY);
  ctx.lineTo(-barrelOuterR, barrelTopY);
  ctx.lineTo(-barrelOuterR, barrelBottomY);
  ctx.lineTo(barrelOuterR, barrelBottomY);
  ctx.closePath();

  ctx.clip('evenodd');

  // Fill with fluid color (downcomer region)
  // New architecture: vessel.fluid IS the downcomer
  // Legacy: outsideBarrelFluid was the downcomer (fallback to vessel.fluid)
  const downcomerFluid = (vessel as any).outsideBarrelFluid ?? vessel.fluid;
  if (downcomerFluid) {
    const layers = getPhaseLayers(vessel, downcomerFluid, isSimulating);
    renderFluidWithNcg(ctx, downcomerFluid, -innerR, -h / 2, innerR * 2, h, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(-innerR, -h / 2, innerR * 2, h);
  }

  ctx.restore();

  // Draw the core barrel
  ctx.fillStyle = COLORS.steelDark;

  // Left barrel wall
  ctx.fillRect(-barrelOuterR, barrelTopY, vessel.barrelThickness * view.zoom, barrelHeight);

  // Right barrel wall
  ctx.fillRect(barrelInnerR, barrelTopY, vessel.barrelThickness * view.zoom, barrelHeight);

  // Draw fluid inside barrel - stratified if two-phase
  // Look up core barrel for fluid (new architecture) or fall back to vessel.fluid (legacy)
  let coreBarrel: CoreBarrelComponent | undefined;
  if (vessel.coreBarrelId && plantState) {
    coreBarrel = plantState.components.get(vessel.coreBarrelId) as CoreBarrelComponent;
  }
  const coreFluid = coreBarrel?.fluid ?? vessel.fluid;

  ctx.save();
  ctx.beginPath();
  ctx.rect(-barrelInnerR, barrelTopY, barrelInnerR * 2, barrelHeight);
  ctx.clip();

  if (coreFluid) {
    const layers = getPhaseLayers(vessel, coreFluid, isSimulating);
    renderFluidWithNcg(ctx, coreFluid, -barrelInnerR, barrelTopY, barrelInnerR * 2, barrelHeight, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(-barrelInnerR, barrelTopY, barrelInnerR * 2, barrelHeight);
  }

  ctx.restore();

  // Draw fuel rods inside the barrel (if this reactor vessel has a core)
  // Fuel properties are on core barrel (new) or vessel (legacy)
  const fuelRodCount = coreBarrel?.fuelRodCount ?? (vessel as any).fuelRodCount;
  if (fuelRodCount && fuelRodCount > 0) {
    const fuelTemp = coreBarrel?.fuelTemperature ?? (vessel as any).fuelTemperature ?? 600;
    const fuelColor = getFuelColor(fuelTemp);

    // Core dimensions: the active core the simulation has, not the barrel
    // bore; coreReflectorGeometry grows the reflector outward from it. Sizing the fuel off barrelDiameter instead drew an Xe-100's
    // 2.4 m bed as a 4.3 m one, filling the barrel the reflector belongs in.
    // Legacy fallbacks keep the fuel inside the barrel as before.
    const coreDiameterWorld = (coreBarrel && coreCylinder(coreBarrel).diameter)
      ?? (vessel as any).coreDiameter
      ?? (vessel.barrelDiameter - vessel.barrelThickness / 2);

    // Fuel geometry lives on the core barrel (new architecture); it is what
    // the simulation's fuel-coolant convection actually uses, so the drawn
    // rods match the thermally coupled region. Legacy fallbacks keep the
    // rods inside the barrel.
    const barrelHeightWorld = barrelHeight / view.zoom;
    const coreHeightWorld = coreBarrel?.activeFuelHeight
      ?? (vessel as any).coreHeight
      ?? barrelHeightWorld * 0.9;
    const coreHeightPx = coreHeightWorld * view.zoom;

    // Position of the fuel above the barrel-region bottom (lower plenum)
    const coreBottomElevWorld = coreBarrel?.coreBottomElevation
      ?? barrelHeightWorld * 0.1;
    const coreTop = barrelBottomY - coreBottomElevWorld * view.zoom - coreHeightPx;

    renderCore(ctx, coreBarrel, vessel, view, fuelColor, {
      diameter: coreDiameterWorld, height: coreHeightWorld, top: coreTop,
      aboveBase: barrelExtent.bottom + coreBottomElevWorld,
      floor: vessel.wallThickness,
    }, plantState);
  }

  // Draw barrel top and bottom plates with holes for connections
  ctx.fillStyle = COLORS.steelDark;
  const plateThickness = 3;

  // Find connections between vessel (downcomer) and core barrel regions
  let bottomConnectionFlowArea = 0;
  let topConnectionFlowArea = 0;

  // New architecture: connections between vessel and coreBarrel
  const coreBarrelId = vessel.coreBarrelId;
  // Legacy architecture: connections between insideBarrel and outsideBarrel
  const legacyInsideId = (vessel as any).insideBarrelId;
  const legacyOutsideId = (vessel as any).outsideBarrelId;

  if (connections) {
    for (const conn of connections) {
      // New architecture: vessel <-> coreBarrel connections
      if (coreBarrelId) {
        const connectsVessel = conn.fromComponentId === vessel.id || conn.toComponentId === vessel.id;
        const connectsCoreBarrel = conn.fromComponentId === coreBarrelId || conn.toComponentId === coreBarrelId;

        if (connectsVessel && connectsCoreBarrel && conn.flowArea) {
          const portId = conn.fromComponentId === coreBarrelId ? conn.fromPortId : conn.toPortId;
          if (portId.includes('bottom')) {
            bottomConnectionFlowArea += conn.flowArea;
          } else if (portId.includes('top')) {
            topConnectionFlowArea += conn.flowArea;
          }
        }
      }
      // Legacy architecture: insideBarrel <-> outsideBarrel connections
      else if (legacyInsideId && legacyOutsideId) {
        const connectsInside = conn.fromComponentId === legacyInsideId || conn.toComponentId === legacyInsideId;
        const connectsOutside = conn.fromComponentId === legacyOutsideId || conn.toComponentId === legacyOutsideId;

        if (connectsInside && connectsOutside && conn.flowArea) {
          const portId = conn.fromComponentId === legacyInsideId ? conn.fromPortId : conn.toPortId;
          if (portId.includes('bottom')) {
            bottomConnectionFlowArea += conn.flowArea;
          } else if (portId.includes('top')) {
            topConnectionFlowArea += conn.flowArea;
          }
        }
      }
    }
  }

  // Bottom plate - draw if there's a gap (space between barrel and vessel bottom)
  if (vessel.barrelBottomGap > 0.1) {
    if (bottomConnectionFlowArea > 0) {
      // Calculate hole size from flow area (A = π*r²)
      const holeRadius = Math.sqrt(bottomConnectionFlowArea / Math.PI) * view.zoom;
      // Cap at barrel outer radius (hole can't be bigger than barrel)
      const holeRadiusClamped = Math.min(holeRadius, barrelOuterR);

      if (holeRadiusClamped >= barrelOuterR - 1) {
        // Hole is full width - don't draw plate at all (open gap)
      } else if (holeRadiusClamped > 2) {
        // Draw plate with hole
        ctx.fillRect(-barrelOuterR, barrelBottomY - plateThickness, barrelOuterR - holeRadiusClamped, plateThickness);
        ctx.fillRect(holeRadiusClamped, barrelBottomY - plateThickness, barrelOuterR - holeRadiusClamped, plateThickness);
      } else {
        // Hole too small to see, draw solid plate
        ctx.fillRect(-barrelOuterR, barrelBottomY - plateThickness, barrelOuterR * 2, plateThickness);
      }
    } else {
      // No connection - draw solid plate
      ctx.fillRect(-barrelOuterR, barrelBottomY - plateThickness, barrelOuterR * 2, plateThickness);
    }
  }

  // Top plate - draw if there's a gap
  if (vessel.barrelTopGap > 0.1) {
    if (topConnectionFlowArea > 0) {
      const holeRadius = Math.sqrt(topConnectionFlowArea / Math.PI) * view.zoom;
      const holeRadiusClamped = Math.min(holeRadius, barrelOuterR);

      if (holeRadiusClamped >= barrelOuterR - 1) {
        // Hole is full width - don't draw plate
      } else if (holeRadiusClamped > 2) {
        ctx.fillRect(-barrelOuterR, barrelTopY, barrelOuterR - holeRadiusClamped, plateThickness);
        ctx.fillRect(holeRadiusClamped, barrelTopY, barrelOuterR - holeRadiusClamped, plateThickness);
      } else {
        ctx.fillRect(-barrelOuterR, barrelTopY, barrelOuterR * 2, plateThickness);
      }
    } else {
      ctx.fillRect(-barrelOuterR, barrelTopY, barrelOuterR * 2, plateThickness);
    }
  }

  // Vessel outline - single continuous path (no dome transition lines!)
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();

  // Left side going up
  ctx.moveTo(-outerR, h / 2 - domeR);
  ctx.lineTo(-outerR, -h / 2 + domeR);

  // Top dome
  ctx.arc(0, -h / 2 + domeR, outerR, Math.PI, 0, false);

  // Right side going down
  ctx.lineTo(outerR, h / 2 - domeR);

  // Bottom dome
  ctx.arc(0, h / 2 - domeR, outerR, 0, Math.PI, false);

  ctx.closePath();
  ctx.stroke();

  // Core barrel outline - only draw edges where barrel doesn't meet dome
  ctx.strokeStyle = COLORS.steel;
  ctx.lineWidth = 1;
  ctx.beginPath();

  // Left vertical edge
  ctx.moveTo(-barrelOuterR, barrelTopY);
  ctx.lineTo(-barrelOuterR, barrelBottomY);

  // Bottom edge (only if there's a gap)
  if (vessel.barrelBottomGap > 0.05) {
    ctx.lineTo(barrelOuterR, barrelBottomY);
  } else {
    ctx.moveTo(barrelOuterR, barrelBottomY);
  }

  // Right vertical edge
  ctx.lineTo(barrelOuterR, barrelTopY);

  // Top edge (only if there's a gap)
  if (vessel.barrelTopGap > 0.05) {
    ctx.lineTo(-barrelOuterR, barrelTopY);
  }

  ctx.stroke();

  // Thermal power readout centered on the ACTIVE FUEL region (the rods sit
  // low in the barrel, so the barrel midpoint would float above them). Core
  // data lives on the core barrel in the new architecture, or on the vessel
  // itself in legacy plants.
  {
    const barrelHeightWorld = (barrelBottomY - barrelTopY) / view.zoom;
    const fuelHeightWorld = coreBarrel?.activeFuelHeight
      ?? (vessel as any).coreHeight
      ?? barrelHeightWorld * 0.9;
    const fuelBottomElevWorld = coreBarrel?.coreBottomElevation ?? barrelHeightWorld * 0.1;
    const fuelCenterY = barrelBottomY - (fuelBottomElevWorld + fuelHeightWorld / 2) * view.zoom;
    renderCorePowerLabel(ctx, [vessel.coreBarrelId, vessel.id], fuelCenterY, view);
  }
}

/**
 * Adds the outline of the space a pebble bed stands in: chute, hopper and
 * straight side, up to screen height `topY`. `baseY` is the screen height of
 * the bed's nominal bottom, which the shape's heights are measured from.
 */
function pebbleSpacePath(ctx: CanvasRenderingContext2D, bed: PebbleBedShape, baseY: number, zoom: number, topY: number): void {
  const R = bed.radius * zoom, rc = bed.chuteRadius * zoom;
  const y = (z: number) => baseY - z * zoom;
  ctx.moveTo(-R, topY);
  ctx.lineTo(R, topY);
  ctx.lineTo(R, y(bed.hopperTop));
  ctx.lineTo(rc, y(bed.hopperBottom));
  ctx.lineTo(rc, y(bed.chuteBottom));
  ctx.lineTo(-rc, y(bed.chuteBottom));
  ctx.lineTo(-rc, y(bed.hopperBottom));
  ctx.lineTo(-R, y(bed.hopperTop));
  ctx.closePath();
}

/**
 * Draw a packed bed of fuel pebbles (graphite spheres with dispersed TRISO
 * kernels): the core, the heap on top of it and the hopper and chute below.
 * Pebbles use the same temperature color as rod pellets with a dark graphite
 * rim. The drawing is representative, not 1:1: pebbles are floored at a
 * visible pixel size and thinned so a full core stays cheap to draw at any
 * zoom.
 *
 * `fillFraction` is how much of the bed is still there (1 = as built), which
 * falls as pebbles spill out through a break - see PebbleSpillRateOperator,
 * whose own bed height falls the same way. The rows are laid out from the
 * BOTTOM so that draining moves the surface and leaves the pebbles beneath it
 * where they were, and a pebble whose centre is above the surface is dropped
 * rather than clipped, so the surface comes out as ragged as a real bed's
 * instead of razor-cut. `pipeHolds` is what the pipe under the chute holds
 * (m3), the last to empty.
 */
function renderPebbleBed(
  ctx: CanvasRenderingContext2D,
  bed: PebbleBedShape,
  baseY: number,
  fuelColor: string,
  pebbleDiameterWorld: number,
  zoom: number,
  fillFraction: number = 1,
  pipeHolds = 0,
): void {
  if (!(zoom > 0)) return;
  const dPx = drawnPebbleDiameter(bed, pebbleDiameterWorld, zoom) * zoom;
  const r = dPx / 2;
  const rowHeight = dPx * 0.866; // hex close packing
  const coreRadiusPx = bed.radius * zoom;
  const apex = bedApexAt(bed, fillFraction, pipeHolds);
  const topY = baseY - apex * zoom;

  ctx.save();
  ctx.beginPath();
  pebbleSpacePath(ctx, bed, baseY, zoom, Math.min(topY - dPx, baseY - bed.hopperTop * zoom));
  ctx.clip();

  // The gaps between pebbles are in their shade. Kept a radius under the
  // surface, so the pebbles alone make its edge.
  const surfaceEdgeY = baseY - bedSurfaceAt(bed, apex, bed.radius) * zoom + r;
  const floorY = baseY - bed.chuteBottom * zoom;
  ctx.fillStyle = COLORS.graphite;
  ctx.beginPath();
  ctx.moveTo(0, topY + r);
  ctx.lineTo(coreRadiusPx, surfaceEdgeY);
  ctx.lineTo(coreRadiusPx, Math.max(floorY, surfaceEdgeY));
  ctx.lineTo(-coreRadiusPx, Math.max(floorY, surfaceEdgeY));
  ctx.lineTo(-coreRadiusPx, surfaceEdgeY);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = fuelColor;
  ctx.strokeStyle = '#333';
  ctx.lineWidth = 1;

  let row = 0;
  for (let cy = baseY - bed.chuteBottom * zoom - r; cy > topY - r; cy -= rowHeight, row++) {
    // Widest the space gets over this row's height
    const reach = bedRadiusAt(bed, (baseY - cy + r) / zoom) * zoom + r;
    const xStart = -coreRadiusPx + (row % 2 === 1 ? r : 0);
    let col = 0;
    for (let cx = xStart + r; cx < coreRadiusPx + r; cx += dPx, col++) {
      if (Math.abs(cx) > reach) continue;
      // Deterministic per-pebble jitter so the bed looks poured, not gridded,
      // and doesn't shimmer between frames
      const h1 = Math.sin(row * 127.1 + col * 311.7) * 43758.5453;
      const h2 = Math.sin(row * 269.5 + col * 183.3) * 28001.8384;
      const jx = ((h1 - Math.floor(h1)) - 0.5) * r * 0.6;
      const jy = ((h2 - Math.floor(h2)) - 0.5) * r * 0.4;
      if ((baseY - cy - jy) / zoom > bedSurfaceAt(bed, apex, (cx + jx) / zoom)) continue;

      ctx.beginPath();
      ctx.arc(cx + jx, cy + jy, r * 0.95, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * The pebbles standing in a defuel chute, over its run as projected (`pts`,
 * each with the bore's width there), full up to `fill` of its length from its
 * lower end. `perBore` is the size they are drawn at in the core
 * (drawnPebbleDiameter) over the chute's bore.
 */
export function renderChutePebbles(
  ctx: CanvasRenderingContext2D, pts: ReadonlyArray<{ x: number; y: number; w: number }>, lowerEnd: 'start' | 'end',
  fill: number, perBore: number, fuelColor: string,
): void {
  const run = lowerEnd === 'start' ? [...pts] : [...pts].reverse();
  const lengths = run.slice(1).map((p, i) => Math.hypot(p.x - run[i].x, p.y - run[i].y));
  let left = fill * lengths.reduce((a, b) => a + b, 0);
  let row = 0;
  for (let i = 0; i < lengths.length && left > 0; i++) {
    const a = run[i], b = run[i + 1], L = lengths[i];
    if (!(L > 0)) continue;
    const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
    const w = (a.w + b.w) / 2, d = perBore * w, r = d / 2, full = Math.min(L, left);
    ctx.save();
    // Packed as they are in the core: cut off at the wall, the gaps in shade
    // to a radius under their surface
    ctx.beginPath();
    ctx.moveTo(a.x - uy * a.w / 2, a.y + ux * a.w / 2);
    ctx.lineTo(b.x - uy * b.w / 2, b.y + ux * b.w / 2);
    ctx.lineTo(b.x + uy * b.w / 2, b.y - ux * b.w / 2);
    ctx.lineTo(a.x + uy * a.w / 2, a.y - ux * a.w / 2);
    ctx.closePath();
    ctx.clip();
    ctx.strokeStyle = COLORS.graphite;
    ctx.lineWidth = Math.max(a.w, b.w);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    const backed = full < L ? Math.max(0, full - r) : L;
    ctx.lineTo(a.x + ux * backed, a.y + uy * backed);
    ctx.stroke();
    ctx.fillStyle = fuelColor;
    ctx.strokeStyle = '#333';
    ctx.lineWidth = 1;
    const m = Math.ceil(w / d / 2 + 0.5);
    for (let s = r; s < full; s += 0.866 * d, row++) {
      for (let k = -m; k <= m; k++) {
        const across = (k + (row % 2) / 2) * d;
        if (Math.abs(across) > w / 2 + r) continue;
        ctx.beginPath();
        ctx.arc(a.x + ux * s - uy * across, a.y + uy * s + ux * across, r * 0.95, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
    left -= L;
  }
}

function renderValve(ctx: CanvasRenderingContext2D, valve: ValveComponent, view: ViewState, connections?: Connection[]): void {
  const d = valve.diameter * view.zoom;

  // Different rendering based on valve type with different size multipliers
  if (valve.valveType === 'check') {
    // Check valves: 30% larger
    const bodySize = d * 1.5 * 1.3;
    renderCheckValve(ctx, valve, view, d * 1.3, bodySize, connections);
  } else if (valve.valveType === 'relief' || valve.valveType === 'porv') {
    // Relief valves and PORVs: 30% larger
    const bodySize = d * 1.5 * 1.3;
    renderReliefValve(ctx, valve, view, d * 1.3, bodySize);
  } else if (valve.valveType === 'blowout') {
    // Blowout panels: a plate in a frame, not a piece of inline hardware
    renderBlowoutPanel(ctx, valve, view, d * 1.3, d * 1.5 * 1.3);
  } else {
    // Standard valve (gate, globe, ball, butterfly): 15% larger
    const bodySize = d * 1.5 * 1.15;
    renderStandardValve(ctx, valve, view, d * 1.15, bodySize);
  }
}

/**
 * The cavities of a bowtie valve body - its two halves, shrunk about their
 * centroids to leave the steel wall - plus the throat the opening leaves
 * between them. Every piece is wound the same way as rect(), so under the
 * nonzero rule they add up rather than cutting holes in each other.
 */
function valveBodyCavity(ctx: CanvasRenderingContext2D, d: number, bodySize: number, opening: number): void {
  const k = 0.72;
  for (const s of [-1, 1]) {
    const cx = s * bodySize / 3;
    const pts = s < 0
      ? [[-bodySize / 2, -d / 2], [0, 0], [-bodySize / 2, d / 2]]
      : [[bodySize / 2, d / 2], [0, 0], [bodySize / 2, -d / 2]];
    pts.forEach(([px, py], i) => {
      const x = cx + k * (px - cx), y = k * py;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
  }
  if (opening > 0) {
    const w = d * opening * 0.8;
    ctx.rect(-bodySize / 2, -w / 2, bodySize, w);
  }
}

/**
 * The fluid in a valve body, drawn the way a vessel's is (renderFluidWithNcg):
 * with a level when the node's phases have separated, as a blend of the two
 * when they have not - from the node's own synced layers, so the picture
 * says what the model does. `cavity` traces
 * where the fluid is; `box` is that region's extent in the valve's frame.
 *
 * The surface is level on SCREEN whichever way the valve is turned (the 2.5D
 * view rotates the context by the component's rotation, the grid does not):
 * the fill undoes whatever rotation the current transform carries and spans
 * the box as it stands after the turn.
 */
function renderValveFluid(
  ctx: CanvasRenderingContext2D,
  valve: ValveComponent,
  cavity: () => void,
  box: { x: number; y: number; w: number; h: number }
): void {
  if (!valve.fluid) return;
  ctx.save();
  ctx.beginPath();
  cavity();
  ctx.clip();
  const m = ctx.getTransform();
  const th = Math.atan2(m.b, m.a);
  ctx.rotate(-th);
  const c = Math.cos(th), s = Math.sin(th);
  const xs: number[] = [], ys: number[] = [];
  for (const [px, py] of [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]) {
    xs.push(c * px - s * py);
    ys.push(s * px + c * py);
  }
  const x0 = Math.min(...xs), y0 = Math.min(...ys);
  renderFluidWithNcg(ctx, valve.fluid, x0, y0, Math.max(...xs) - x0, Math.max(...ys) - y0,
    getPhaseLayers(valve, valve.fluid, true), 2);
  ctx.restore();
}

function renderStandardValve(ctx: CanvasRenderingContext2D, valve: ValveComponent, view: ViewState, d: number, bodySize: number): void {
  // Valve body - bowtie shape for gate valve
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.beginPath();
  ctx.moveTo(-bodySize / 2, -d / 2);
  ctx.lineTo(0, 0);
  ctx.lineTo(-bodySize / 2, d / 2);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(bodySize / 2, -d / 2);
  ctx.lineTo(0, 0);
  ctx.lineTo(bodySize / 2, d / 2);
  ctx.closePath();
  ctx.fill();

  // The fluid in the body's two cavities and, open, through the throat
  renderValveFluid(ctx, valve, () => valveBodyCavity(ctx, d, bodySize, valve.opening),
    { x: -bodySize / 2, y: -d / 2, w: bodySize, h: d });

  // Valve stem
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-3, -d / 2 - 15, 6, 15);

  // Handwheel
  ctx.strokeStyle = valve.opening > 0 ? COLORS.safe : COLORS.warning;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(0, -d / 2 - 20, 10, 0, Math.PI * 2);
  ctx.stroke();

  // Opening indicator text
  ctx.fillStyle = '#fff';
  ctx.font = `${10 * readoutScale(view.zoom / 50)}px monospace`;
  ctx.textAlign = 'center';
  ctx.fillText(`${Math.round(valve.opening * 100)}%`, 0, -d / 2 - 35);
}

function renderCheckValve(ctx: CanvasRenderingContext2D, valve: ValveComponent, view: ViewState, d: number, bodySize: number, connections?: Connection[]): void {
  // Check valve body - bowtie shape like standard valve
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.beginPath();
  ctx.moveTo(-bodySize / 2, -d / 2);
  ctx.lineTo(0, 0);
  ctx.lineTo(-bodySize / 2, d / 2);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(bodySize / 2, -d / 2);
  ctx.lineTo(0, 0);
  ctx.lineTo(bodySize / 2, d / 2);
  ctx.closePath();
  ctx.fill();

  // The fluid in the body's two cavities and, open, through the throat
  renderValveFluid(ctx, valve, () => valveBodyCavity(ctx, d, bodySize, valve.opening),
    { x: -bodySize / 2, y: -d / 2, w: bodySize, h: d });

  // Check valve flapper/disc with hinge animation
  // When closed: diagonal at ~45 degrees (blocking flow)
  // When open: swings to nearly horizontal (~10 degrees from horizontal)
  //
  // The flapper's arrow points the way the valve passes flow: from its
  // inlet port to its outlet port. The drawing frame shares the ports'
  // local x axis (the caller rotates the context by component.rotation,
  // the same rotation the ports get), so a valve whose outlet sits at
  // lower local x than its inlet is drawn mirrored. Before this every
  // check valve pointed right, whichever way it was plumbed.
  ctx.save();
  if (checkValveFlowSign(valve, connections) < 0) ctx.scale(-1, 1);
  const arrowLen = bodySize * 1.2;  // 25% longer arrow
  const hingeX = -arrowLen / 3;     // Move hinge more toward center
  const hingeY = arrowLen / 4;      // Move hinge upward (smaller Y = higher)

  // Angle: closed = 45 degrees (blocking), open = ~80 degrees (nearly horizontal)
  // The flapper rotates around the hinge point
  const closedAngle = -Math.PI / 4;  // 45 degrees up-right
  const openAngle = -Math.PI / 10;   // Nearly horizontal (still slightly angled)
  const currentAngle = closedAngle + (openAngle - closedAngle) * valve.opening;

  // Calculate end point of flapper based on angle
  const flapperLen = arrowLen * 1.0;  // Full length flapper
  const flapperEndX = hingeX + Math.cos(currentAngle) * flapperLen;
  const flapperEndY = hingeY + Math.sin(currentAngle) * flapperLen;

  // Draw hinge circle at base
  ctx.fillStyle = COLORS.steelDark;
  ctx.beginPath();
  ctx.arc(hingeX, hingeY, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#666';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Draw flapper line
  ctx.strokeStyle = valve.opening > 0 ? COLORS.safe : '#222';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(hingeX, hingeY);
  ctx.lineTo(flapperEndX, flapperEndY);
  ctx.stroke();

  // Arrow head at end of flapper
  const headSize = arrowLen * 0.25;
  const headAngle = currentAngle;
  // Arrow head perpendicular to flapper direction
  ctx.beginPath();
  ctx.moveTo(flapperEndX, flapperEndY);
  ctx.lineTo(
    flapperEndX - headSize * Math.cos(headAngle) - headSize * 0.5 * Math.sin(headAngle),
    flapperEndY - headSize * Math.sin(headAngle) + headSize * 0.5 * Math.cos(headAngle)
  );
  ctx.moveTo(flapperEndX, flapperEndY);
  ctx.lineTo(
    flapperEndX - headSize * Math.cos(headAngle) + headSize * 0.5 * Math.sin(headAngle),
    flapperEndY - headSize * Math.sin(headAngle) - headSize * 0.5 * Math.cos(headAngle)
  );
  ctx.stroke();
  ctx.restore();

  // Label
  ctx.fillStyle = '#fff';
  ctx.font = `${9 * readoutScale(view.zoom / 50)}px monospace`;
  ctx.textAlign = 'center';
  ctx.fillText('CHK', 0, d / 2 + 12);
}

/**
 * +1 when a check valve passes flow toward local +x (outlet port at higher
 * local x than the inlet), -1 when it passes flow toward -x.
 *
 * The physics seats the valve against reverse flow on its CONNECTION, whose
 * from->to order is the passing direction, so the plumbing is the authority:
 * the inlet is the port a connection arrives at (valve is the `to` end) and
 * the outlet the port one leaves from (valve is the `from` end). A valve
 * with fewer than two lines on it falls back to its declared port directions,
 * then to port order (first = inlet, second = outlet).
 */
export function checkValveFlowSign(valve: ValveComponent, connections?: Connection[]): 1 | -1 {
  const ports = valve.ports ?? [];
  const portById = (id: string | undefined) => ports.find(p => p.id === id);
  let inlet = portById(connections?.find(c => c.toComponentId === valve.id)?.toPortId);
  let outlet = portById(connections?.find(c => c.fromComponentId === valve.id)?.fromPortId);
  if (!inlet) inlet = ports.find(p => p.direction === 'in' && p !== outlet) ?? ports.find(p => p !== outlet);
  if (!outlet) outlet = ports.find(p => p.direction === 'out' && p !== inlet) ?? ports.find(p => p !== inlet);
  if (!inlet || !outlet || inlet === outlet) return 1;
  return outlet.position.x < inlet.position.x ? -1 : 1;
}

function renderReliefValve(ctx: CanvasRenderingContext2D, valve: ValveComponent, view: ViewState, d: number, bodySize: number): void {
  // Relief valve / PORV: inlet from bottom, outlet to side, spring on top
  const bodyWidth = bodySize * 0.8;
  const bodyHeight = bodySize * 1.2;

  // Main valve body (vertical rectangular shape)
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(-bodyWidth / 2, -bodyHeight / 2, bodyWidth, bodyHeight);

  // Inlet pipe from bottom
  const pipeWidth = d * 0.6;
  const pipeLength = d * 0.5;
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(-pipeWidth / 2, bodyHeight / 2, pipeWidth, pipeLength);

  // Flow path in inlet (if open)
  if (valve.fluid) {
    const fluidColor = getFluidColor(valve.fluid);
    if (valve.opening > 0) {
      // Show fluid flowing up through inlet
      ctx.fillStyle = fluidColor;
      ctx.fillRect(-pipeWidth / 2 + 2, bodyHeight / 2, pipeWidth - 4, pipeLength);
    }
  }

  // Outlet pipe to the right side
  const outletY = -bodyHeight / 4;
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(bodyWidth / 2, outletY - pipeWidth / 2, pipeLength, pipeWidth);

  // Flow path in outlet (if open)
  if (valve.opening > 0 && valve.fluid) {
    ctx.fillStyle = getFluidColor(valve.fluid);
    ctx.fillRect(bodyWidth / 2, outletY - pipeWidth / 2 + 2, pipeLength, pipeWidth - 4);
  }

  // Internal chamber (darker)
  const chamberInset = 3;
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-bodyWidth / 2 + chamberInset, -bodyHeight / 2 + chamberInset,
               bodyWidth - chamberInset * 2, bodyHeight - chamberInset * 2);

  // Stopper/disc (moves based on opening)
  const stopperHeight = bodyHeight * 0.15;
  const stopperY = -bodyHeight / 2 + chamberInset + (bodyHeight * 0.3) * (1 - valve.opening);

  // The fluid in the body below the disc (the spring's bonnet above it is
  // the vented side), with its level as a tank shows one
  const wetTop = stopperY + stopperHeight;
  const wetW = bodyWidth - chamberInset * 2;
  const wetH = bodyHeight / 2 - chamberInset - wetTop;
  renderValveFluid(ctx, valve, () => ctx.rect(-wetW / 2, wetTop, wetW, wetH),
    { x: -wetW / 2, y: wetTop, w: wetW, h: wetH });
  ctx.fillStyle = valve.opening > 0 ? COLORS.warning : hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(-bodyWidth / 2 + chamberInset + 2, stopperY,
               bodyWidth - chamberInset * 2 - 4, stopperHeight);

  // Spring coil above stopper (pushing down)
  const springTop = -bodyHeight / 2 + chamberInset + 2;
  const springBottom = stopperY;
  const springCoils = 5;
  const springWidth = bodyWidth * 0.4;

  ctx.strokeStyle = '#aaa';
  ctx.lineWidth = 2;
  ctx.beginPath();

  for (let i = 0; i <= springCoils; i++) {
    const y = springTop + (springBottom - springTop) * (i / springCoils);
    const x = (i % 2 === 0) ? -springWidth / 2 : springWidth / 2;
    if (i === 0) {
      ctx.moveTo(0, y);
      ctx.lineTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.lineTo(0, springBottom);
  ctx.stroke();

  // Spring cap on top
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(-bodyWidth / 3, -bodyHeight / 2 - 5, bodyWidth * 2 / 3, 8);

  // Adjustment bolt on top (for setpoint)
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-4, -bodyHeight / 2 - 12, 8, 10);

  // Hex head
  ctx.beginPath();
  ctx.arc(0, -bodyHeight / 2 - 15, 6, 0, Math.PI * 2);
  ctx.fill();

  // Label with setpoint or state
  ctx.fillStyle = '#fff';
  ctx.font = `${9 * readoutScale(view.zoom / 50)}px monospace`;
  ctx.textAlign = 'center';

  if (valve.valveType === 'porv') {
    const state = valve.opening > 0 ? 'OPEN' : 'SHUT';
    ctx.fillText(`PORV ${state}`, 0, bodyHeight / 2 + pipeLength + 12);
  } else {
    const setpointBar = valve.setpoint ? (valve.setpoint / 1e5).toFixed(0) : '???';
    ctx.fillText(`RV ${setpointBar}bar`, 0, bodyHeight / 2 + pipeLength + 12);
  }
}

/**
 * A blowout panel (valveType 'blowout'): a frangible plate in a frame, drawn
 * face-on, not the bowtie body the other valve types get. A panel is an
 * opening in a wall rather than a piece of inline hardware, and drawing it as
 * a valve made the cavity relief panels read as pipework.
 *
 * The plate is cross-scored, which is how a real one is made to let go
 * predictably, so it bursts into four triangular petals that fold back
 * against the frame. `opening` drives the fold: each petal's apex travels
 * from the aperture centre out to its own edge, so at 0 the plate is whole
 * and at 1 the aperture is clear. Panels latch open, so once blown it stays
 * that way - the drawing says so too.
 */
function renderBlowoutPanel(ctx: CanvasRenderingContext2D, valve: ValveComponent, view: ViewState, d: number, bodySize: number): void {
  const H = bodySize / 2;
  const rim = bodySize * 0.14;
  const a = H - rim;                 // half the aperture
  const open = Math.max(0, Math.min(1, valve.opening));

  // Frame: the sleeve the panel is set into, as thick as the wall around it
  ctx.fillStyle = hotColor(COLORS.steel, valve.wallTemperature);
  ctx.fillRect(-H, -H, bodySize, bodySize);
  ctx.strokeStyle = COLORS.steelDark;
  ctx.lineWidth = 1;
  ctx.strokeRect(-H, -H, bodySize, bodySize);

  // What is behind the plate: dark when shut, the escaping fluid once it goes
  ctx.fillStyle = COLORS.graphiteDark;
  ctx.fillRect(-a, -a, a * 2, a * 2);
  renderValveFluid(ctx, valve, () => ctx.rect(-a, -a, a * 2, a * 2),
    { x: -a, y: -a, w: a * 2, h: a * 2 });

  // The four petals, each folding back onto its own edge of the frame
  const corners: Array<[number, number, number, number]> = [
    [-a, -a, a, -a],   // top
    [a, -a, a, a],     // east
    [a, a, -a, a],     // bottom
    [-a, a, -a, -a],   // west
  ];
  ctx.fillStyle = hotColor(COLORS.steelHighlight, valve.wallTemperature);
  ctx.strokeStyle = COLORS.steelDark;
  for (const [x1, y1, x2, y2] of corners) {
    // Apex: the aperture centre when whole, the edge's own midpoint when folded
    const apexX = ((x1 + x2) / 2) * open;
    const apexY = ((y1 + y2) / 2) * open;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.lineTo(apexX, apexY);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // Bolt heads holding the frame down. The radius scales with the panel, so
  // on a small one they fade out rather than needing a size cutoff.
  const boltR = rim * 0.3;
  ctx.fillStyle = COLORS.steelDark;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(sx * (H - rim / 2), sy * (H - rim / 2), boltR, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Label: the differential it is built to let go at, or that it has
  const blown = open > 0;
  const dp = valve.blowoutDifferential;
  ctx.fillStyle = blown ? COLORS.warning : '#fff';
  ctx.font = `${9 * readoutScale(view.zoom / 50)}px monospace`;
  ctx.textAlign = 'center';
  ctx.fillText(blown ? 'BLOWN' : `BP ${dp ? (dp / 1e5).toFixed(2) : '?'}bar`, 0, H + d * 0.5);
}

function renderHeatExchanger(ctx: CanvasRenderingContext2D, hx: HeatExchangerComponent, view: ViewState): void {
  // Defensive: ensure valid dimensions
  const w = Math.max((hx.width || 2) * view.zoom, 20);
  const h = Math.max((hx.height || 4) * view.zoom, 20);
  const hxType = hx.hxType || 'utube';

  // The shell wall the simulation heats and bursts
  const wallThicknessM = hxShellWall(hx).thickness;
  const wallPx = Math.max(wallThicknessM * view.zoom, 2);

  // Detect orientation: horizontal when width > height, vertical when height > width
  const isHorizontal = w > h;

  // For U-tube, add a semi-circular bulge at the U-bend end
  // The bulge center is at the edge of the rectangular shell
  const bulgeRadius = isHorizontal ? h / 2 : w / 2;
  // Canvas throws on a negative radius: zoomed far out the whole shell can
  // be thinner on screen than the 2px-floored wall it is drawn with
  const innerBulgeRadius = Math.max(1, bulgeRadius - wallPx);

  // Shell-side fluid dimensions
  const innerW = Math.max(w - wallPx * 2, 10);
  const innerH = Math.max(h - wallPx * 2, 10);
  const innerLeft = -w / 2 + wallPx;
  const innerTop = -h / 2 + wallPx;

  // Draw shell and fluid together to avoid seams
  // First draw the outer shell shape
  ctx.fillStyle = hotColor(COLORS.steel, hx.wallTemperature);
  ctx.beginPath();
  if (hxType === 'utube') {
    if (isHorizontal) {
      // Horizontal U-tube: bulge on right side, arc centered at right edge of rect
      ctx.moveTo(-w / 2, -h / 2);
      ctx.lineTo(w / 2, -h / 2);
      ctx.arc(w / 2, 0, bulgeRadius, -Math.PI / 2, Math.PI / 2);
      ctx.lineTo(-w / 2, h / 2);
      ctx.closePath();
    } else {
      // Vertical U-tube: bulge on top, arc centered at top edge of rect
      ctx.moveTo(-w / 2, h / 2);
      ctx.lineTo(-w / 2, -h / 2);
      ctx.arc(0, -h / 2, bulgeRadius, Math.PI, 0);
      ctx.lineTo(w / 2, h / 2);
      ctx.closePath();
    }
  } else {
    ctx.rect(-w / 2, -h / 2, w, h);
  }
  { const endHalo = beginHeatHalo(ctx, hx.wallTemperature); ctx.fill(); endHalo(); }

  // Now draw the inner fluid region (clipped)
  ctx.save();
  ctx.beginPath();
  if (hxType === 'utube') {
    if (isHorizontal) {
      // Inner region - arc centered at same point but with smaller radius
      ctx.moveTo(innerLeft, innerTop);
      ctx.lineTo(w / 2, innerTop);
      ctx.arc(w / 2, 0, innerBulgeRadius, -Math.PI / 2, Math.PI / 2);
      ctx.lineTo(innerLeft, h / 2 - wallPx);
      ctx.closePath();
    } else {
      // Inner region - arc centered at same point but with smaller radius
      ctx.moveTo(innerLeft, h / 2 - wallPx);
      ctx.lineTo(innerLeft, -h / 2);
      ctx.arc(0, -h / 2, innerBulgeRadius, Math.PI, 0);
      ctx.lineTo(w / 2 - wallPx, h / 2 - wallPx);
      ctx.closePath();
    }
  } else {
    ctx.rect(innerLeft, innerTop, innerW, innerH);
  }
  ctx.clip();

  if (hx.secondaryFluid) {
    // HX shell side always uses quality-based calculation (no stored fillLevel)
    const layers = getPhaseLayers(hx, hx.secondaryFluid, true);
    // For clipped region, draw a larger rect that fills the clip area
    const fluidW = hxType === 'utube' ? (isHorizontal ? innerW + bulgeRadius : innerW) : innerW;
    const fluidH = hxType === 'utube' ? (isHorizontal ? innerH : innerH + bulgeRadius) : innerH;
    renderFluidWithNcg(ctx, hx.secondaryFluid, innerLeft, innerTop - (hxType === 'utube' && !isHorizontal ? bulgeRadius : 0), fluidW, fluidH, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(innerLeft, innerTop - (hxType === 'utube' && !isHorizontal ? bulgeRadius : 0),
      innerW + (hxType === 'utube' && isHorizontal ? bulgeRadius : 0),
      innerH + (hxType === 'utube' && !isHorizontal ? bulgeRadius : 0));
  }
  ctx.restore();

  // Tubes (primary side) - rendering depends on hxType and orientation
  // Use a small visual tube count (cap at 10 for rendering)
  const visualTubeCount = Math.min(Math.max(hx.tubeCount || 5, 1), 10);
  const tubeSheetThickness = 5;

  // Tube bundles sharing this shell. Each is drawn into its own slot across
  // the shell - the same slots the construction manager put its ports in, so
  // a bundle's nozzles land on the bundle they belong to - and each carries
  // its own tube-side fluid (main.ts syncs bundleFluids from the sim).
  const nBundles = hxBundleCount(hx);
  const tubesPerBundle = Math.max(2, Math.floor(visualTubeCount / nBundles));
  const bundleFluid = (b: number): Fluid | undefined => hx.bundleFluids?.[b] ?? hx.primaryFluid;
  /**
   * Pixelated liquid/vapor speckle for a two-phase fluid, flat colour
   * otherwise. `variant` gives each region its own noise so a band does not
   * wear the same constellation as the band or bundle beside it - see
   * createTwoPhasePattern. Regions are numbered bundle-major with room for
   * the three phase bands plus the bundle's own bulk fill.
   */
  const REGIONS_PER_BUNDLE = 4;
  const fillFor = (f: Fluid | undefined, variant: number): string | CanvasPattern =>
    createTwoPhasePattern(ctx, f, 3, variant) || (f ? getFluidColor(f) : '#111');
  const bundleFillOf = (b: number): string | CanvasPattern =>
    fillFor(bundleFluid(b), b * REGIONS_PER_BUNDLE + 3);

  // Tube-side header fills, reassigned per bundle as the plenum loop below
  // walks across the shell (the tube loops paint through
  // paintBundleInterior). A moving-boundary bundle knows what actually sits
  // at each end of the tube run - the first and last phase sections with any
  // length - so its headers show that instead of the bundle's bulk average,
  // which reads two-phase whenever the boiler holds any mixture at all.
  let inletFill: string | CanvasPattern = bundleFillOf(0);
  let outletFill: string | CanvasPattern = bundleFillOf(0);
  const setPlenumFills = (b: number): void => {
    const section = hx.tubeSections?.[b];
    let first = -1;
    let last = -1;
    if (section) {
      for (let s = 0; s < 3; s++) {
        if (section.lengthFracs[s] > 1e-3) {
          if (first < 0) first = s;
          last = s;
        }
      }
    }
    if (!section || first < 0) {
      inletFill = outletFill = bundleFillOf(b);
      return;
    }
    inletFill = fillFor(section.fluids[first], b * REGIONS_PER_BUNDLE + first);
    outletFill = fillFor(section.fluids[last], b * REGIONS_PER_BUNDLE + last);
  };

  /**
   * Paint one bundle's tube interiors.
   *
   * A moving-boundary bundle is painted in BANDS along the flow axis -
   * subcooled, boiling, superheated - so a once-through boiler shows where it
   * is actually boiling instead of averaging the whole tube into one tepid
   * colour. Each band is a clip rectangle spanning its length fraction; the
   * caller's `paint` just redraws the same tube interiors it always did, and
   * the clip decides which slice of them survives. Anything without a
   * partition (lumped tubes, plain exchangers) paints once, as before.
   *
   * Flow runs left-to-right in a horizontal shell and BOTTOM-TO-TOP in a
   * vertical one (feed at the tube sheet, steam off the top), which is the
   * direction the bundle's ports are laid out in. `inletEnd`/`outletEnd` are
   * that axis's screen coordinates for the ends of the DRAWN tube run, not
   * the shell - band boundaries have to land on the tubes themselves.
   */
  const paintBundleInterior = (
    b: number,
    inletEnd: number,
    outletEnd: number,
    paintFluid: (fill: string | CanvasPattern) => void
  ): void => {
    // Glowing tube metal is opaque and outshines the fluid drawn through
    // it: lay the hot wall over each interior in proportion to the glow
    const tubeGlow = incandescentIntensity(hx.tubeMetalTemperature ?? 0);
    const paint = tubeGlow > 0.01
      ? (fill: string | CanvasPattern) => {
          paintFluid(fill);
          ctx.save();
          ctx.globalAlpha = tubeGlow;
          paintFluid(hotColor(COLORS.steel, hx.tubeMetalTemperature));
          ctx.restore();
        }
      : paintFluid;
    const section = hx.tubeSections?.[b];
    if (!section) {
      paint(bundleFillOf(b));
      return;
    }
    const span = outletEnd - inletEnd;
    let start = 0;
    for (let s = 0; s < 3; s++) {
      const frac = section.lengthFracs[s];
      // Skip a section that does not exist (a flooded boiler has no superheat
      // band); a hairline clip would just alias against its neighbours
      if (!(frac > 1e-3)) { start += frac; continue; }
      const end = start + frac;
      // Half a pixel of overlap on each side, so neighbouring bands do not
      // leave a seam of bare steel between them
      const a = inletEnd + span * start - Math.sign(span) * 0.5;
      const z = inletEnd + span * end + Math.sign(span) * 0.5;
      ctx.save();
      ctx.beginPath();
      if (isHorizontal) {
        ctx.rect(Math.min(a, z), -h * 2, Math.abs(z - a), h * 4);
      } else {
        ctx.rect(-w * 2, Math.min(a, z), w * 4, Math.abs(z - a));
      }
      ctx.clip();
      paint(fillFor(section.fluids[s], b * REGIONS_PER_BUNDLE + s));
      ctx.restore();
      start = end;
    }
  };

  if (isHorizontal) {
    // HORIZONTAL ORIENTATION: tubes run left-to-right, bundles stack vertically
    const slotH = innerH / nBundles;
    const tubeSpacing = slotH / (tubesPerBundle + 1);
    const tubeRadius = Math.max(Math.min(tubeSpacing * 0.25, 6), 2);
    // Scale tube wall thickness proportionally with tube radius (roughly 20% of radius)
    const tubeWall = Math.max(tubeRadius * 0.25, 1);

    // Wavy path shared by the helical steel and fluid strokes, so the two
    // always trace the same coil
    const helicalPathH = (y: number, waveAmplitude: number, waveFreq: number) => {
      ctx.beginPath();
      for (let j = 0; j <= waveFreq; j++) {
        const xPos = innerLeft + tubeSheetThickness + (innerW - tubeSheetThickness - 10) * (j / waveFreq);
        const yOffset = (j % 2 === 0) ? -waveAmplitude : waveAmplitude;
        if (j === 0) ctx.moveTo(xPos, y + yOffset);
        else ctx.lineTo(xPos, y + yOffset);
      }
    };
    const waveAmplitude = tubeSpacing * 0.3;
    const waveFreq = 8;
    const uBendX = innerLeft + innerW - tubeRadius - tubeWall;

    // Ends of the drawn tube run along the flow axis, per tube style - feed
    // enters at the left tube sheet in every case
    const tubeInletX = innerLeft + tubeSheetThickness;
    const tubeOutletX =
      hxType === 'straight' ? innerLeft + innerW - tubeSheetThickness
      : hxType === 'helical' ? innerLeft + innerW - 10
      : uBendX;

    for (let b = 0; b < nBundles; b++) {
      const tubeY = (i: number) => innerTop + b * slotH + tubeSpacing * (i + 1);

      // Steel first, for every tube in the bundle, then the interiors - the
      // interior pass runs once per phase section under a clip, and it must
      // not be painted over by a later tube's wall
      for (let i = 0; i < tubesPerBundle; i++) {
        const y = tubeY(i);
        if (hxType === 'straight') {
          ctx.fillStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          ctx.fillRect(innerLeft + tubeSheetThickness, y - tubeRadius - tubeWall, innerW - tubeSheetThickness * 2, (tubeRadius + tubeWall) * 2);
        } else if (hxType === 'helical') {
          ctx.strokeStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          ctx.lineWidth = (tubeRadius + tubeWall) * 2;
          helicalPathH(y, waveAmplitude, waveFreq);
          ctx.stroke();
        } else {
          // U-tube - tubes with U-bends at the right end. Bend center sits
          // where the tubes meet the bulge arc.
          ctx.fillStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          ctx.beginPath();
          ctx.arc(innerLeft + tubeSheetThickness, y, tubeRadius + tubeWall, Math.PI / 2, -Math.PI / 2);
          ctx.lineTo(uBendX, y - tubeRadius - tubeWall);
          ctx.arc(uBendX, y, tubeRadius + tubeWall, -Math.PI / 2, Math.PI / 2);
          ctx.lineTo(innerLeft + tubeSheetThickness, y + tubeRadius + tubeWall);
          ctx.closePath();
          ctx.fill();
        }
      }

      paintBundleInterior(b, tubeInletX, tubeOutletX, (fill) => {
        for (let i = 0; i < tubesPerBundle; i++) {
          const y = tubeY(i);
          if (hxType === 'straight') {
            ctx.fillStyle = fill;
            ctx.fillRect(innerLeft + tubeSheetThickness + tubeWall, y - tubeRadius, innerW - tubeSheetThickness * 2 - tubeWall * 2, tubeRadius * 2);
          } else if (hxType === 'helical') {
            ctx.strokeStyle = fill;
            ctx.lineWidth = tubeRadius * 2;
            helicalPathH(y, waveAmplitude, waveFreq);
            ctx.stroke();
          } else {
            ctx.fillStyle = fill;
            ctx.beginPath();
            ctx.arc(innerLeft + tubeSheetThickness, y, tubeRadius, Math.PI / 2, -Math.PI / 2);
            ctx.lineTo(uBendX, y - tubeRadius);
            ctx.arc(uBendX, y, tubeRadius, -Math.PI / 2, Math.PI / 2);
            ctx.lineTo(innerLeft + tubeSheetThickness, y + tubeRadius);
            ctx.closePath();
            ctx.fill();
          }
        }
      });
    }

    // Draw tube sheet(s) - vertical for horizontal orientation
    ctx.fillStyle = COLORS.steelDark;
    ctx.fillRect(innerLeft, innerTop, tubeSheetThickness, innerH);
    if (hxType === 'straight') {
      ctx.fillRect(innerLeft + innerW - tubeSheetThickness, innerTop, tubeSheetThickness, innerH);
    }
  } else {
    // VERTICAL ORIENTATION: tubes run bottom-to-top, bundles side by side
    const slotW = innerW / nBundles;
    const tubeSpacing = slotW / (tubesPerBundle + 1);
    const tubeRadius = Math.max(Math.min(tubeSpacing * 0.25, 6), 2);
    // Scale tube wall thickness proportionally with tube radius (roughly 20% of radius)
    const tubeWall = Math.max(tubeRadius * 0.25, 1);

    // Wavy path shared by the helical steel and fluid strokes, so the two
    // always trace the same coil
    const helicalPathV = (x: number, waveAmplitude: number, waveFreq: number) => {
      ctx.beginPath();
      for (let j = 0; j <= waveFreq; j++) {
        const yPos = innerTop + tubeSheetThickness + (innerH - tubeSheetThickness - 10) * (j / waveFreq);
        const xOffset = (j % 2 === 0) ? -waveAmplitude : waveAmplitude;
        if (j === 0) ctx.moveTo(x + xOffset, yPos);
        else ctx.lineTo(x + xOffset, yPos);
      }
    };
    const waveAmplitude = tubeSpacing * 0.3;
    const waveFreq = 8; // Number of waves along the height

    // U-tube: tube sheet at the BOTTOM, U-bends at the TOP (standard SG
    // configuration). The bend center sits where the tubes meet the bulge.
    const uBendY = innerTop + tubeRadius + tubeWall;
    // Ends of the drawn tube run along the flow axis. Feed enters at the
    // bottom tube sheet and steam leaves at the top, so the inlet end is the
    // LARGER screen Y - paintBundleInterior handles the reversed axis.
    const tubeInletY = innerTop + innerH - tubeSheetThickness;
    const tubeOutletY =
      hxType === 'straight' ? innerTop + tubeSheetThickness
      : hxType === 'helical' ? innerTop + tubeSheetThickness
      : uBendY;

    for (let b = 0; b < nBundles; b++) {
      const tubeX = (i: number) => innerLeft + b * slotW + tubeSpacing * (i + 1);

      const uTubePathV = (x: number, r: number) => {
        ctx.beginPath();
        ctx.arc(x, uBendY, r, Math.PI, 0);
        ctx.lineTo(x + r, innerTop + innerH - tubeSheetThickness);
        ctx.arc(x, innerTop + innerH - tubeSheetThickness, r, 0, Math.PI);
        ctx.lineTo(x - r, uBendY);
        ctx.closePath();
      };

      // Steel for every tube in the bundle first; the interiors follow in
      // their own pass, once per phase section under a clip, and must not be
      // painted over by a later tube's wall
      for (let i = 0; i < tubesPerBundle; i++) {
        const x = tubeX(i);
        if (hxType === 'straight') {
          ctx.fillStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          ctx.fillRect(x - tubeRadius - tubeWall, innerTop + tubeSheetThickness, (tubeRadius + tubeWall) * 2, innerH - tubeSheetThickness * 2);
        } else if (hxType === 'helical') {
          ctx.strokeStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          ctx.lineWidth = (tubeRadius + tubeWall) * 2;
          helicalPathV(x, waveAmplitude, waveFreq);
          ctx.stroke();
        } else {
          ctx.fillStyle = hotColor(COLORS.steel, hx.tubeMetalTemperature);
          uTubePathV(x, tubeRadius + tubeWall);
          ctx.fill();
        }
      }

      paintBundleInterior(b, tubeInletY, tubeOutletY, (fill) => {
        for (let i = 0; i < tubesPerBundle; i++) {
          const x = tubeX(i);
          if (hxType === 'straight') {
            ctx.fillStyle = fill;
            ctx.fillRect(x - tubeRadius, innerTop + tubeSheetThickness + tubeWall, tubeRadius * 2, innerH - tubeSheetThickness * 2 - tubeWall * 2);
          } else if (hxType === 'helical') {
            ctx.strokeStyle = fill;
            ctx.lineWidth = tubeRadius * 2;
            helicalPathV(x, waveAmplitude, waveFreq);
            ctx.stroke();
          } else {
            ctx.fillStyle = fill;
            uTubePathV(x, tubeRadius);
            ctx.fill();
          }
        }
      });
    }

    // Draw tube sheet(s) - horizontal for vertical orientation
    ctx.fillStyle = COLORS.steelDark;
    if (hxType === 'straight') {
      // Straight tubes have tube sheets at both ends
      ctx.fillRect(innerLeft, innerTop, innerW, tubeSheetThickness);
      ctx.fillRect(innerLeft, innerTop + innerH - tubeSheetThickness, innerW, tubeSheetThickness);
    } else if (hxType === 'utube') {
      // U-tube has tube sheet at bottom only
      ctx.fillRect(innerLeft, innerTop + innerH - tubeSheetThickness, innerW, tubeSheetThickness);
    } else {
      // Helical has tube sheet at bottom
      ctx.fillRect(innerLeft, innerTop + innerH - tubeSheetThickness, innerW, tubeSheetThickness);
    }
  }

  // Draw plenums (semi-ellipsoid tube-side headers)
  const plenumLength = (hx.plenumLength || 0) * view.zoom;
  if (plenumLength > 0) {
    const plenumColor = hotColor(COLORS.steel, hx.wallTemperature);
    const plenumHighlight = COLORS.steelHighlight;
    const dividerThickness = 3; // Pixels for divider plate
    // Canvas throws on a negative radius: zoomed far out the plenum can be
    // shorter on screen than the 2px-floored wall it is drawn with
    const plenumInnerLen = Math.max(1, plenumLength - wallPx);

    // One header per bundle, centered on the bundle's slot and only as wide
    // as that slot - so a two-bundle exchanger shows two separate headers
    // with the nozzles of each sitting on their own.
    for (let b = 0; b < nBundles; b++) {
      setPlenumFills(b);

      if (isHorizontal) {
        // Horizontal HX: plenums are vertical semi-ellipsoids at left (and right for straight tubes)
        const plenumRadiusY = h / 2 / nBundles;   // Match this bundle's share of the shell
        const cy = -h / 2 + (2 * b + 1) * plenumRadiusY;
        // Canvas throws on a negative radius, and a many-bundle exchanger's
        // header can be thinner than the wall it is drawn with
        const plenumInnerY = Math.max(1, plenumRadiusY - wallPx);

        if (hxType === 'utube') {
          // U-tube: single plenum at left, divided in half by a divider plate
          // Draw plenum cap (semi-ellipse extending to the left)
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.fill();

          // Fill top (inlet) half of plenum with primary fluid using clip
          ctx.save();
          ctx.beginPath();
          ctx.rect(-w / 2 - plenumLength - 1, cy - plenumRadiusY, plenumLength + 2, plenumRadiusY - dividerThickness / 2);
          ctx.clip();
          ctx.fillStyle = inletFill;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumInnerLen, plenumInnerY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.fill();
          ctx.restore();

          // Fill bottom (outlet) half of plenum with primary fluid using clip
          ctx.save();
          ctx.beginPath();
          ctx.rect(-w / 2 - plenumLength - 1, cy + dividerThickness / 2, plenumLength + 2, plenumRadiusY);
          ctx.clip();
          ctx.fillStyle = outletFill;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumInnerLen, plenumInnerY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.fill();
          ctx.restore();

          // Draw divider plate on top of fluid
          ctx.fillStyle = COLORS.steelDark;
          ctx.fillRect(-w / 2 - plenumLength + wallPx, cy - dividerThickness / 2, plenumInnerLen, dividerThickness);

          // Plenum outline
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.stroke();
        } else {
          // Straight/helical: plenums at both ends
          // Left (inlet) plenum (bulges to the left)
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.fill();
          ctx.fillStyle = inletFill;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumInnerLen, plenumInnerY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.fill();
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(-w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, true);
          ctx.stroke();

          // Right (outlet) plenum (bulges to the right)
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, false);
          ctx.fill();
          ctx.fillStyle = outletFill;
          ctx.beginPath();
          ctx.ellipse(w / 2, cy, plenumInnerLen, plenumInnerY, 0, -Math.PI / 2, Math.PI / 2, false);
          ctx.fill();
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(w / 2, cy, plenumLength, plenumRadiusY, 0, -Math.PI / 2, Math.PI / 2, false);
          ctx.stroke();
        }
      } else {
        // Vertical HX: plenums are horizontal semi-ellipsoids at bottom (and top for straight tubes)
        const plenumRadiusX = w / 2 / nBundles;   // Match this bundle's share of the shell
        const cx = -w / 2 + (2 * b + 1) * plenumRadiusX;
        // Canvas throws on a negative radius, and a many-bundle exchanger's
        // header can be thinner than the wall it is drawn with
        const plenumInnerX = Math.max(1, plenumRadiusX - wallPx);

        if (hxType === 'utube') {
          // U-tube: single plenum at bottom, divided in half by a divider plate
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumRadiusX, plenumLength, 0, 0, Math.PI, false);
          ctx.fill();

          // Fill right (inlet) half of plenum with primary fluid using clip
          ctx.save();
          ctx.beginPath();
          ctx.rect(cx + dividerThickness / 2, h / 2 - 1, plenumRadiusX, plenumLength + 2);
          ctx.clip();
          ctx.fillStyle = inletFill;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumInnerX, plenumInnerLen, 0, 0, Math.PI, false);
          ctx.fill();
          ctx.restore();

          // Fill left (outlet) half of plenum with primary fluid using clip
          ctx.save();
          ctx.beginPath();
          ctx.rect(cx - plenumRadiusX, h / 2 - 1, plenumRadiusX - dividerThickness / 2, plenumLength + 2);
          ctx.clip();
          ctx.fillStyle = outletFill;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumInnerX, plenumInnerLen, 0, 0, Math.PI, false);
          ctx.fill();
          ctx.restore();

          // Draw divider plate on top of fluid
          ctx.fillStyle = COLORS.steelDark;
          ctx.fillRect(cx - dividerThickness / 2, h / 2, dividerThickness, plenumInnerLen);

          // Plenum outline
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumRadiusX, plenumLength, 0, 0, Math.PI, false);
          ctx.stroke();
        } else {
          // Straight/helical: plenums at both ends
          // Bottom plenum
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumRadiusX, plenumLength, 0, 0, Math.PI, false);
          ctx.fill();
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumRadiusX, plenumLength, 0, 0, Math.PI, false);
          ctx.stroke();
          // Fill with the inlet-end fluid (feed enters at the bottom)
          ctx.fillStyle = inletFill;
          ctx.beginPath();
          ctx.ellipse(cx, h / 2, plenumInnerX, Math.max(1, plenumLength - 2), 0, 0, Math.PI, false);
          ctx.fill();

          // Top plenum
          ctx.fillStyle = plenumColor;
          ctx.beginPath();
          ctx.ellipse(cx, -h / 2, plenumRadiusX, plenumLength, 0, Math.PI, 0, false);
          ctx.fill();
          ctx.strokeStyle = plenumHighlight;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.ellipse(cx, -h / 2, plenumRadiusX, plenumLength, 0, Math.PI, 0, false);
          ctx.stroke();
          // Fill with the outlet-end fluid (steam leaves at the top)
          ctx.fillStyle = outletFill;
          ctx.beginPath();
          ctx.ellipse(cx, -h / 2, plenumInnerX, Math.max(1, plenumLength - 2), 0, Math.PI, 0, false);
          ctx.fill();
        }
      }
    }
  }

  // Outline - match the shell shape
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();
  if (hxType === 'utube') {
    if (isHorizontal) {
      // Horizontal U-tube: bulge on right side
      ctx.moveTo(-w / 2, -h / 2);
      ctx.lineTo(w / 2, -h / 2);
      ctx.arc(w / 2, 0, bulgeRadius, -Math.PI / 2, Math.PI / 2);
      ctx.lineTo(-w / 2, h / 2);
      ctx.closePath();
    } else {
      // Vertical U-tube: bulge on top
      ctx.moveTo(-w / 2, h / 2);
      ctx.lineTo(-w / 2, -h / 2);
      ctx.arc(0, -h / 2, bulgeRadius, Math.PI, 0);
      ctx.lineTo(w / 2, h / 2);
      ctx.closePath();
    }
  } else {
    ctx.rect(-w / 2, -h / 2, w, h);
  }
  ctx.stroke();
}

function renderTurbineGenerator(ctx: CanvasRenderingContext2D, turbine: TurbineGeneratorComponent, view: ViewState): void {
  const w = turbine.width * view.zoom;
  const h = turbine.height * view.zoom;

  // Determine inlet/exhaust sides based on orientation
  // orientation 'left-right' means inlet on left (small), exhaust on right (large)
  // orientation 'right-left' means inlet on right (small), exhaust on left (large)
  const isLeftRight = turbine.orientation !== 'right-left';

  // Inlet (HP) side is smaller, exhaust (LP) side is larger
  const inletH = h * 0.4;   // HP end is ~40% of exhaust diameter
  const exhaustH = h;        // LP end is full diameter

  // Turbine casing - trapezoidal shape (small at inlet, large at exhaust)
  ctx.fillStyle = COLORS.steel;
  ctx.beginPath();
  if (isLeftRight) {
    // Inlet left, exhaust right
    ctx.moveTo(-w / 2, -inletH / 2);      // Top left (inlet - small)
    ctx.lineTo(w / 2, -exhaustH / 2);     // Top right (exhaust - large)
    ctx.lineTo(w / 2, exhaustH / 2);      // Bottom right
    ctx.lineTo(-w / 2, inletH / 2);       // Bottom left (inlet - small)
  } else {
    // Inlet right, exhaust left
    ctx.moveTo(-w / 2, -exhaustH / 2);    // Top left (exhaust - large)
    ctx.lineTo(w / 2, -inletH / 2);       // Top right (inlet - small)
    ctx.lineTo(w / 2, inletH / 2);        // Bottom right
    ctx.lineTo(-w / 2, exhaustH / 2);     // Bottom left (exhaust - large)
  }
  ctx.closePath();
  ctx.fill();

  // Steam path visualization (if running)
  if (turbine.running && turbine.inletFluid) {
    ctx.fillStyle = getFluidColor(turbine.inletFluid);
    ctx.globalAlpha = 0.6;
    ctx.beginPath();
    if (isLeftRight) {
      ctx.moveTo(-w / 2 + 5, -inletH / 2 + 5);
      ctx.lineTo(w / 2 - 5, -exhaustH / 2 + 5);
      ctx.lineTo(w / 2 - 5, exhaustH / 2 - 5);
      ctx.lineTo(-w / 2 + 5, inletH / 2 - 5);
    } else {
      ctx.moveTo(-w / 2 + 5, -exhaustH / 2 + 5);
      ctx.lineTo(w / 2 - 5, -inletH / 2 + 5);
      ctx.lineTo(w / 2 - 5, inletH / 2 - 5);
      ctx.lineTo(-w / 2 + 5, exhaustH / 2 - 5);
    }
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1.0;
  }

  // Rotor shaft (horizontal line through center)
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-w / 2 - 10, -3, w + 20, 6);

  // Blades representation (vertical lines inside the casing)
  // Number of blade rows scales with turbine stages
  ctx.strokeStyle = turbine.running ? '#aabbcc' : '#556677';
  ctx.lineWidth = 2;
  const bladeCount = Math.max(4, (turbine.stages || 3) * 2);
  for (let i = 0; i < bladeCount; i++) {
    const x = -w / 2 + (w / (bladeCount + 1)) * (i + 1);
    // Blade height increases from inlet to exhaust
    const progress = (i + 1) / (bladeCount + 1);
    const bladeProgress = isLeftRight ? progress : (1 - progress);
    const bladeH = inletH / 2 + (exhaustH - inletH) / 2 * bladeProgress;
    ctx.beginPath();
    ctx.moveTo(x, -bladeH + 3);
    ctx.lineTo(x, bladeH - 3);
    ctx.stroke();
  }

  // Generator on the shaft beyond the end it is coupled to
  const genR = exhaustH / 3;
  const genX = generatorSide(turbine) * (w / 2 + genR + 5);
  ctx.fillStyle = COLORS.steel;
  ctx.beginPath();
  ctx.arc(genX, 0, genR, 0, Math.PI * 2);
  ctx.fill();

  // Generator outline
  ctx.strokeStyle = turbine.running ? COLORS.safe : '#666';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(genX, 0, genR, 0, Math.PI * 2);
  ctx.stroke();

  // Power indicator - get actual power from simulation state
  const turbineStats = getTurbineCondenserState();
  const powerMW = turbineStats.turbinePower / 1e6;
  if (powerMW > 0 || turbine.running) {
    const fontSize = 8.5 * readoutScale(view.zoom / 50);
    ctx.font = `bold ${fontSize}px monospace`;
    ctx.fillStyle = '#1a1a1a'; // Dark text for readability
    ctx.textAlign = 'center';
    ctx.fillText(`${powerMW.toFixed(0)} MW`, genX, genR + 15);
  }

  // Turbine outline
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();
  if (isLeftRight) {
    ctx.moveTo(-w / 2, -inletH / 2);
    ctx.lineTo(w / 2, -exhaustH / 2);
    ctx.lineTo(w / 2, exhaustH / 2);
    ctx.lineTo(-w / 2, inletH / 2);
  } else {
    ctx.moveTo(-w / 2, -exhaustH / 2);
    ctx.lineTo(w / 2, -inletH / 2);
    ctx.lineTo(w / 2, inletH / 2);
    ctx.lineTo(-w / 2, exhaustH / 2);
  }
  ctx.closePath();
  ctx.stroke();
}

function renderTurbineDrivenPump(ctx: CanvasRenderingContext2D, tdPump: TurbineDrivenPumpComponent, view: ViewState): void {
  // Turbine-driven pump with trapezoidal turbine and centrifugal pump volute
  const w = tdPump.width * view.zoom;
  const h = tdPump.height * view.zoom;

  const isLeftRight = tdPump.orientation !== 'right-left';

  // Layout: turbine on one side, shaft, pump on other side
  const turbineW = w * 0.38;
  const pumpW = w * 0.5;

  // Turbine dimensions - FLIPPED: large end (inlet) away from pump, small end (exhaust) toward pump
  const turbineInletH = h * 0.7;   // Large end (away from pump)
  const turbineExhaustH = h * 0.4; // Small end (toward pump)
  const turbineX = isLeftRight ? -w / 2 + turbineW / 2 : w / 2 - turbineW / 2;

  // Pump dimensions
  const pumpR = Math.min(pumpW, h) * 0.4;
  const pumpX = isLeftRight ? w / 2 - pumpW / 2 : -w / 2 + pumpW / 2;

  // ===== TURBINE (trapezoidal, large end away from pump) =====
  ctx.fillStyle = COLORS.steel;
  ctx.beginPath();
  if (isLeftRight) {
    // Large end on left (inlet), small end on right (exhaust toward pump)
    ctx.moveTo(turbineX - turbineW / 2, -turbineInletH / 2);   // Top left (large)
    ctx.lineTo(turbineX + turbineW / 2, -turbineExhaustH / 2); // Top right (small)
    ctx.lineTo(turbineX + turbineW / 2, turbineExhaustH / 2);  // Bottom right (small)
    ctx.lineTo(turbineX - turbineW / 2, turbineInletH / 2);    // Bottom left (large)
  } else {
    // Large end on right (inlet), small end on left (exhaust toward pump)
    ctx.moveTo(turbineX - turbineW / 2, -turbineExhaustH / 2); // Top left (small)
    ctx.lineTo(turbineX + turbineW / 2, -turbineInletH / 2);   // Top right (large)
    ctx.lineTo(turbineX + turbineW / 2, turbineInletH / 2);    // Bottom right (large)
    ctx.lineTo(turbineX - turbineW / 2, turbineExhaustH / 2);  // Bottom left (small)
  }
  ctx.closePath();
  ctx.fill();

  // Steam flow visualization inside turbine
  if (tdPump.running && tdPump.inletFluid) {
    ctx.fillStyle = getFluidColor(tdPump.inletFluid);
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    if (isLeftRight) {
      ctx.moveTo(turbineX - turbineW / 2 + 3, -turbineInletH / 2 + 3);
      ctx.lineTo(turbineX + turbineW / 2 - 3, -turbineExhaustH / 2 + 3);
      ctx.lineTo(turbineX + turbineW / 2 - 3, turbineExhaustH / 2 - 3);
      ctx.lineTo(turbineX - turbineW / 2 + 3, turbineInletH / 2 - 3);
    } else {
      ctx.moveTo(turbineX - turbineW / 2 + 3, -turbineExhaustH / 2 + 3);
      ctx.lineTo(turbineX + turbineW / 2 - 3, -turbineInletH / 2 + 3);
      ctx.lineTo(turbineX + turbineW / 2 - 3, turbineInletH / 2 - 3);
      ctx.lineTo(turbineX - turbineW / 2 + 3, turbineExhaustH / 2 - 3);
    }
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1.0;
  }

  // Turbine blade rows - darker and thicker for visibility
  ctx.strokeStyle = tdPump.running ? '#556677' : '#3a4455';
  ctx.lineWidth = 3;
  const bladeCount = Math.max(4, (tdPump.stages || 2) * 2);
  for (let i = 0; i < bladeCount; i++) {
    const x = turbineX - turbineW / 2 + (turbineW / (bladeCount + 1)) * (i + 1);
    const progress = (i + 1) / (bladeCount + 1);
    // Blades shrink from inlet (large) to exhaust (small)
    const bladeProgress = isLeftRight ? progress : (1 - progress);
    const bladeH = turbineInletH / 2 - (turbineInletH - turbineExhaustH) / 2 * bladeProgress;
    ctx.beginPath();
    ctx.moveTo(x, -bladeH + 4);
    ctx.lineTo(x, bladeH - 4);
    ctx.stroke();
  }

  // Turbine outline
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();
  if (isLeftRight) {
    ctx.moveTo(turbineX - turbineW / 2, -turbineInletH / 2);
    ctx.lineTo(turbineX + turbineW / 2, -turbineExhaustH / 2);
    ctx.lineTo(turbineX + turbineW / 2, turbineExhaustH / 2);
    ctx.lineTo(turbineX - turbineW / 2, turbineInletH / 2);
  } else {
    ctx.moveTo(turbineX - turbineW / 2, -turbineExhaustH / 2);
    ctx.lineTo(turbineX + turbineW / 2, -turbineInletH / 2);
    ctx.lineTo(turbineX + turbineW / 2, turbineInletH / 2);
    ctx.lineTo(turbineX - turbineW / 2, turbineExhaustH / 2);
  }
  ctx.closePath();
  ctx.stroke();

  // ===== SHAFT connecting turbine exhaust to pump center =====
  const shaftY = 0;
  const shaftH = 8;
  ctx.fillStyle = COLORS.steelDark;
  const shaftStart = isLeftRight ? turbineX + turbineW / 2 : pumpX;
  const shaftEnd = isLeftRight ? pumpX : turbineX - turbineW / 2;
  ctx.fillRect(Math.min(shaftStart, shaftEnd), shaftY - shaftH / 2, Math.abs(shaftEnd - shaftStart), shaftH);

  // Coupling flange
  const couplingX = (turbineX + pumpX) / 2;
  ctx.fillStyle = COLORS.steelDark;
  ctx.beginPath();
  ctx.arc(couplingX, shaftY, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 1;
  ctx.stroke();

  // ===== PUMP (centrifugal volute - ~300 deg spiral with outlet up, inlet below) =====
  // The volute is a circle that bulges out on one side into a tangential discharge nozzle

  // Main pump casing (base circle)
  ctx.fillStyle = COLORS.steel;
  ctx.beginPath();
  ctx.arc(pumpX, 0, pumpR, 0, Math.PI * 2);
  ctx.fill();

  // Volute bulge - extends from the base circle toward the discharge
  // The bulge is on the side opposite to where the shaft enters
  const bulgeDir = isLeftRight ? 1 : -1; // Bulge away from turbine
  const bulgeAngleStart = -Math.PI * 0.6;
  const bulgeAngleEnd = -Math.PI * 0.15;

  ctx.fillStyle = COLORS.steel;
  ctx.beginPath();
  const bulgeSteps = 20;
  for (let i = 0; i <= bulgeSteps; i++) {
    const t = i / bulgeSteps;
    const angle = bulgeAngleStart + t * (bulgeAngleEnd - bulgeAngleStart);
    const bulgeFactor = Math.sin(t * Math.PI) * 0.35;
    const r = pumpR * (1 + bulgeFactor);
    const x = pumpX + Math.cos(angle) * r * bulgeDir;
    const y = Math.sin(angle) * r;
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.fill();

  // Discharge nozzle pointing UP (tangent to the spiral)
  const nozzleWidth = pumpR * 0.35;
  const nozzleLength = pumpR * 0.6;
  const nozzleX = pumpX + bulgeDir * pumpR * 0.5;
  const nozzleTop = -pumpR - nozzleLength;

  ctx.fillStyle = COLORS.steel;
  ctx.fillRect(nozzleX - nozzleWidth / 2, nozzleTop, nozzleWidth, nozzleLength + pumpR * 0.3);

  // Nozzle flange at top
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(nozzleX - nozzleWidth * 0.7, nozzleTop - 4, nozzleWidth * 1.4, 6);

  // Inlet nozzle from BELOW (suction - center of pump)
  const inletWidth = pumpR * 0.4;
  const inletLength = pumpR * 0.5;

  ctx.fillStyle = COLORS.steel;
  ctx.fillRect(pumpX - inletWidth / 2, pumpR - 2, inletWidth, inletLength);

  // Inlet flange at bottom
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(pumpX - inletWidth * 0.65, pumpR + inletLength - 2, inletWidth * 1.3, 5);

  // Pump casing outline
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(pumpX, 0, pumpR, 0, Math.PI * 2);
  ctx.stroke();

  // Draw volute bulge outline
  ctx.beginPath();
  for (let i = 0; i <= bulgeSteps; i++) {
    const t = i / bulgeSteps;
    const angle = bulgeAngleStart + t * (bulgeAngleEnd - bulgeAngleStart);
    const bulgeFactor = Math.sin(t * Math.PI) * 0.35;
    const r = pumpR * (1 + bulgeFactor);
    const x = pumpX + Math.cos(angle) * r * bulgeDir;
    const y = Math.sin(angle) * r;
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();

  // Discharge nozzle outline
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(nozzleX - nozzleWidth / 2, nozzleTop, nozzleWidth, nozzleLength + pumpR * 0.3);

  // Inlet nozzle outline
  ctx.strokeRect(pumpX - inletWidth / 2, pumpR - 2, inletWidth, inletLength + 2);

  // Shaft end visible at pump center
  ctx.fillStyle = COLORS.steelDark;
  ctx.beginPath();
  ctx.arc(pumpX, 0, pumpR * 0.15, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Flow indicator if running
  if (tdPump.running && tdPump.pumpFlow > 0) {
    ctx.font = `${9 * readoutScale(view.zoom / 50)}px monospace`;
    ctx.fillStyle = '#8cf';
    ctx.textAlign = 'center';
    ctx.fillText(`${tdPump.pumpFlow.toFixed(0)} kg/s`, pumpX, pumpR + inletLength + 18);
  }
}

function renderCondenser(ctx: CanvasRenderingContext2D, condenser: CondenserComponent, view: ViewState): void {
  const w = condenser.width * view.zoom;
  const h = condenser.height * view.zoom;
  const wallPx = 4;

  // Shell (outer rectangle)
  ctx.fillStyle = COLORS.steel;
  ctx.fillRect(-w / 2, -h / 2, w, h);

  // Inner cavity - filled with low-pressure steam/condensate
  const innerW = w - wallPx * 2;
  const innerH = h - wallPx * 2;
  const innerLeft = -w / 2 + wallPx;
  const innerTop = -h / 2 + wallPx;

  if (condenser.fluid) {
    // Condenser always uses quality-based calculation (no stored fillLevel)
    // Condensers often have air ingress (NCG), which will be rendered in vapor space
    const layers = getPhaseLayers(condenser, condenser.fluid, true);
    renderFluidWithNcg(ctx, condenser.fluid, innerLeft, innerTop, innerW, innerH, layers);
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(innerLeft, innerTop, innerW, innerH);
  }

  // Cooling water tubes (horizontal, showing cross-section as circles)
  // Limit visual tube count for rendering performance (actual tubeCount used for heat transfer)
  const visualTubeRows = Math.min(condenser.tubeCount, 8);
  const tubeSpacing = innerH / (visualTubeRows + 1);
  const tubeRadius = Math.min(tubeSpacing * 0.3, 4);

  // Draw tube bank as a grid of circles
  const tubeCols = Math.min(Math.floor(innerW / (tubeRadius * 4)), 12);
  for (let row = 0; row < visualTubeRows; row++) {
    const y = innerTop + tubeSpacing * (row + 1);
    for (let col = 0; col < tubeCols; col++) {
      const x = innerLeft + (innerW / (tubeCols + 1)) * (col + 1);

      // Tube wall
      ctx.fillStyle = COLORS.steel;
      ctx.beginPath();
      ctx.arc(x, y, tubeRadius + 1, 0, Math.PI * 2);
      ctx.fill();

      // Cooling water inside (blue for cold water)
      ctx.fillStyle = '#4488cc';
      ctx.beginPath();
      ctx.arc(x, y, tubeRadius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Heat rejection indicator - get actual heat rejection from simulation state
  const condenserStats = getTurbineCondenserState();
  const heatMW = condenserStats.condenserHeatRejection / 1e6;
  const fontSize = 8.5 * readoutScale(view.zoom / 50);
  const smallFontSize = 7 * readoutScale(view.zoom / 50);
  ctx.font = `bold ${fontSize}px monospace`;
  ctx.fillStyle = '#1a1a1a'; // Dark text for readability
  ctx.textAlign = 'center';
  ctx.fillText(`${heatMW.toFixed(0)} MW`, 0, h / 2 + 15);
  ctx.font = `${smallFontSize}px monospace`;
  ctx.fillStyle = '#333';
  ctx.fillText('rejected', 0, h / 2 + 25);

  // Hotwell at bottom (condensate collection)
  ctx.fillStyle = COLORS.steelDark;
  ctx.fillRect(-w / 2, h / 2 - 5, w, 5);

  // Outline
  ctx.strokeStyle = COLORS.steelHighlight;
  ctx.lineWidth = 2;
  ctx.strokeRect(-w / 2, -h / 2, w, h);
}

/** Cabinet title for a PID controller: its label split into up to two lines,
 *  falling back to a name derived from the actuator kind. */
export function controllerTitleLines(controller: ControllerComponent): string[] {
  const actuatorNames: Record<string, string> = {
    'control-rods': 'ROD CONTROL',
    'governor-valve': 'GOVERNOR',
    'valve-position': 'VALVE CTRL',
    'pump-speed': 'PUMP CTRL',
    'heater-power': 'HEATER CTRL',
  };
  const label = controller.label
    ?? actuatorNames[controller.pid?.actuator.kind ?? '']
    ?? (controller.trip ? 'TRIP LOGIC' : 'CONTROLLER');
  // Split "Rod Control (T-avg)" into ["Rod Control", "(T-avg)"]
  const parenIdx = label.indexOf(' (');
  if (parenIdx > 0) {
    return [label.slice(0, parenIdx), label.slice(parenIdx + 1)];
  }
  // Otherwise wrap long labels near the middle at a word break
  if (label.length > 12) {
    const words = label.split(' ');
    if (words.length > 1) {
      let line1 = words[0];
      let i = 1;
      while (i < words.length && (line1 + ' ' + words[i]).length <= label.length / 2 + 2) {
        line1 += ' ' + words[i++];
      }
      const line2 = words.slice(i).join(' ');
      if (line2) return [line1, line2];
    }
  }
  return [label];
}

/**
 * Format a PID setpoint for the cabinet face.
 *
 * A setpoint may be an EXPRESSION now - a ratio station, a cascade - and a
 * measurement may be a composite, so neither the units nor `.toFixed` can be
 * assumed. Getting that wrong here is not a cosmetic bug: this runs inside
 * the canvas render loop, so the TypeError took the whole frame down and left
 * the plant drawn as bare outlines with a dead camera.
 */
function formatPidSetpoint(pid: NonNullable<ControllerComponent['pid']>): string {
  const sp = pid.setpoint;
  if (typeof sp !== 'number') {
    // The cabinet has room for a label, not an algebra lesson.
    const text = describeControllerSignal(sp);
    return text.length > 20 ? `${text.slice(0, 19)}…` : text;
  }
  switch (primaryControllerSignal(pid.sensor)?.kind) {
    case 'node-pressure': return `${(sp / 1e6).toFixed(2)} MPa`;
    case 'node-temperature': return `${sp.toFixed(0)} K`;
    case 'node-level': return `${sp.toFixed(2)} m`;
    case 'reactor-power': return `${(sp * 100).toFixed(0)}%`;
    case 'connection-flow': return `${sp.toFixed(0)} kg/s`;
    default: return `${sp}`;
  }
}

function renderController(ctx: CanvasRenderingContext2D, controller: ControllerComponent, view: ViewState): void {
  const w = controller.width * view.zoom;
  const h = controller.height * view.zoom;

  // Cabinet body - dark gray metal
  ctx.fillStyle = '#3a3a4a';
  ctx.fillRect(-w / 2, -h / 2, w, h);

  // Darker border/frame
  ctx.strokeStyle = '#2a2a3a';
  ctx.lineWidth = Math.max(1, w * 0.02);
  ctx.strokeRect(-w / 2, -h / 2, w, h);

  // Warning stripes at very top (yellow/black diagonal stripes)
  const stripeHeight = h * 0.05;
  ctx.save();
  ctx.beginPath();
  ctx.rect(-w / 2 + 2, -h / 2 + 2, w - 4, stripeHeight);
  ctx.clip();

  const stripeWidth = stripeHeight;
  ctx.fillStyle = '#ffaa00';
  ctx.fillRect(-w / 2, -h / 2, w, stripeHeight + 2);
  ctx.fillStyle = '#222';
  for (let i = -5; i < 15; i++) {
    ctx.beginPath();
    ctx.moveTo(-w / 2 + i * stripeWidth, -h / 2);
    ctx.lineTo(-w / 2 + i * stripeWidth + stripeWidth / 2, -h / 2);
    ctx.lineTo(-w / 2 + i * stripeWidth + stripeWidth / 2 + stripeHeight, -h / 2 + stripeHeight);
    ctx.lineTo(-w / 2 + i * stripeWidth + stripeHeight, -h / 2 + stripeHeight);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Title - what this controller does. Scram cabinets keep the classic red
  // SCRAM label; the others show their loop label (e.g. "Rod Control").
  const isPid = controller.controllerType === 'pid', trip = controller.controllerType === 'trip' ? controller.trip : undefined;
  const titleLines = isPid || trip
    ? controllerTitleLines(controller)
    : ['SCRAM'];
  const maxLineLen = Math.max(...titleLines.map(l => l.length), 1);
  // Monospace glyphs are ~0.62em wide; size the font so the longest line fits
  // the width AND all lines fit the title band above the status panel (a
  // second line otherwise runs under the panel and reads as cut off)
  const titleBand = h * 0.24 - h * 0.06; // stripe bottom to panel top, minus breathing room
  const titleFontSize = Math.min(
    h * 0.13,
    (w * 0.92) / (0.62 * maxLineLen),
    titleBand / (1 + (titleLines.length - 1) * 1.2)
  );
  ctx.font = `bold ${titleFontSize}px monospace`;
  ctx.fillStyle = isPid || trip ? '#ffcc44' : '#ff4444';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const titleTop = -h / 2 + stripeHeight + h * 0.05 + titleFontSize * 0.5;
  titleLines.forEach((line, i) => {
    ctx.fillText(line, 0, titleTop + i * titleFontSize * 1.2);
  });

  // Status panel area (darker inset) - positioned below the title
  const panelTop = -h / 2 + stripeHeight + h * 0.24;
  const panelHeight = h * 0.22;
  ctx.fillStyle = '#1a1a2a';
  ctx.fillRect(-w / 2 + w * 0.08, panelTop, w * 0.84, panelHeight);
  ctx.strokeStyle = '#444';
  ctx.lineWidth = 1;
  ctx.strokeRect(-w / 2 + w * 0.08, panelTop, w * 0.84, panelHeight);

  // Status text. Scram: connection to a core. PID: mode + setpoint.
  const isConnected = isPid || trip
    ? controller.pid !== undefined || trip !== undefined
    : controller.connectedCoreId !== undefined && controller.connectedCoreId !== '';
  ctx.font = `${h * 0.09}px monospace`;
  ctx.textAlign = 'left';
  if (isPid && controller.pid) {
    const manual = controller.pid.mode === 'manual';
    ctx.fillStyle = manual ? '#fa4' : '#6f6';
    ctx.fillText(manual ? 'MANUAL' : 'AUTO', -w / 2 + w * 0.12, panelTop + panelHeight * 0.4);
    ctx.fillStyle = '#9cf';
    ctx.fillText(`SP ${formatPidSetpoint(controller.pid)}`, -w / 2 + w * 0.12, panelTop + panelHeight * 0.7);
  } else if (trip) {
    ctx.fillStyle = trip.mode === 'manual' ? '#fa4' : '#6f6';
    ctx.fillText(trip.mode === 'manual' ? 'INHIBITED' : 'TRIP LOGIC', -w / 2 + w * 0.12, panelTop + panelHeight * 0.4);
    ctx.fillStyle = '#9cf';
    ctx.fillText(`${trip.conditions.length} IN, ${trip.actions.length} OUT`, -w / 2 + w * 0.12, panelTop + panelHeight * 0.7);
  } else {
    ctx.fillStyle = '#6f6';
    ctx.fillText('STATUS:', -w / 2 + w * 0.12, panelTop + panelHeight * 0.4);
    ctx.fillStyle = isConnected ? '#6f6' : '#f66';
    ctx.fillText(isConnected ? 'CONNECTED' : 'NO CORE', -w / 2 + w * 0.12, panelTop + panelHeight * 0.7);
  }

  // Indicator lights row
  const lightsY = panelTop + panelHeight + h * 0.07;
  const lightRadius = w * 0.05;
  const lightSpacing = w * 0.22;

  // Light 1 - Power (green if connected)
  ctx.beginPath();
  ctx.arc(-lightSpacing, lightsY, lightRadius, 0, Math.PI * 2);
  ctx.fillStyle = isConnected ? '#0f0' : '#030';
  ctx.fill();
  ctx.strokeStyle = '#333';
  ctx.lineWidth = Math.max(1, w * 0.015);
  ctx.stroke();

  // Light 2 - Status (amber)
  ctx.beginPath();
  ctx.arc(0, lightsY, lightRadius, 0, Math.PI * 2);
  ctx.fillStyle = isConnected ? '#fa0' : '#330';
  ctx.fill();
  ctx.stroke();

  // Light 3 - Alarm (red, normally off)
  ctx.beginPath();
  ctx.arc(lightSpacing, lightsY, lightRadius, 0, Math.PI * 2);
  ctx.fillStyle = '#300';
  ctx.fill();
  ctx.stroke();

  // Bottom section - buttons/switches
  const buttonY = lightsY + h * 0.12;
  const buttonSize = w * 0.08;

  if (isPid) {
    // Setpoint adjust knob (gray) - PID cabinets have no scram button
    ctx.beginPath();
    ctx.arc(0, buttonY, buttonSize, 0, Math.PI * 2);
    ctx.fillStyle = '#667';
    ctx.fill();
    ctx.strokeStyle = '#334';
    ctx.lineWidth = Math.max(1, w * 0.015);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, buttonY);
    ctx.lineTo(0, buttonY - buttonSize * 0.8);
    ctx.strokeStyle = '#ccd';
    ctx.stroke();
  } else {
    // Manual SCRAM button (red)
    ctx.beginPath();
    ctx.arc(0, buttonY, buttonSize, 0, Math.PI * 2);
    ctx.fillStyle = '#c00';
    ctx.fill();
    ctx.strokeStyle = '#600';
    ctx.lineWidth = Math.max(1, w * 0.015);
    ctx.stroke();

    // Button highlight
    ctx.beginPath();
    ctx.arc(-buttonSize * 0.2, buttonY - buttonSize * 0.2, buttonSize * 0.3, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,100,100,0.4)';
    ctx.fill();
  }

  // Setpoint display at bottom (scram controllers only; PID controllers
  // carry their config in controller.pid instead)
  if (controller.setpoints) {
    ctx.font = `${h * 0.07}px monospace`;
    ctx.fillStyle = '#888';
    ctx.textAlign = 'center';
    const setpointY = buttonY + buttonSize + h * 0.08;
    ctx.fillText(`Hi:${controller.setpoints.highPower}%  Lo:${controller.setpoints.lowPower}%`, 0, setpointY);
    ctx.fillText(`Temp:${Math.round(controller.setpoints.highFuelTemp * 100)}%  Flow:${controller.setpoints.lowCoolantFlow}`, 0, setpointY + h * 0.09);
  }

  // Outer highlight
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1;
  ctx.strokeRect(-w / 2 + 1, -h / 2 + 1, w - 2, h - 2);
}


/**
 * The supply yard in front view (2.5D): an open-fronted shed with the stock
 * standing in it - a bundle of pipe seen end-on whose rows grow with the
 * metres in stock, and a row of crates/pump silhouettes for the equipment.
 *
 * Deliberately plain. The grid view is where a level is meant to be read;
 * this only has to look like a warehouse with things in it from across the
 * site, and to visibly empty as the player builds.
 */
function renderWarehouse(
  ctx: CanvasRenderingContext2D,
  wh: WarehouseComponent,
  view: ViewState
): void {
  const w = (wh.width || 6) * view.zoom;
  const h = getComponentVisualHeight(wh) * view.zoom;
  const x0 = -w / 2, y0 = -h / 2;
  const stock = wh.stock ?? { pipeMeters: 0, components: {} };
  const wall = Math.max(1.5, Math.min(w, h) * 0.05);

  // Shed: dark interior behind a light frame, with a shallow roof overhang
  ctx.fillStyle = '#2b3238';
  ctx.fillRect(x0, y0, w, h);
  ctx.fillStyle = '#7f8a94';
  ctx.fillRect(x0 - w * 0.03, y0 - h * 0.1, w * 1.06, h * 0.12);   // roof
  ctx.fillRect(x0, y0, wall, h);                                     // left post
  ctx.fillRect(x0 + w - wall, y0, wall, h);                          // right post
  ctx.fillStyle = '#5c646c';
  ctx.fillRect(x0, y0 + h - wall, w, wall);                          // floor slab
  ctx.strokeStyle = 'rgba(20, 24, 28, 0.9)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, w, h);

  const inX = x0 + wall + 1;
  const inY = y0 + h * 0.12;
  const inW = w - 2 * wall - 2;
  const inH = h - wall - h * 0.12 - 1;
  if (inW < 4 || inH < 4) return;

  // Pipe bundle, seen end-on: one circle per stick, stacked in rows
  const sticks = Math.ceil(Math.max(0, stock.pipeMeters) / PIPE_METRES_PER_STICK);
  const bundleW = inW * 0.55;
  const d = Math.max(2, Math.min(bundleW / 6, inH / 4));
  const perRow = Math.max(1, Math.floor(bundleW / d));
  const rows = Math.max(1, Math.floor(inH / d));
  const drawn = Math.min(sticks, rows * perRow);
  for (let i = 0; i < drawn; i++) {
    const row = Math.floor(i / perRow);
    const col = i % perRow;
    const cx = inX + (col + 0.5) * d;
    const cy = inY + inH - (row + 0.5) * d;      // stacks up from the floor
    ctx.fillStyle = '#9aa6b1';
    ctx.beginPath();
    ctx.arc(cx, cy, d * 0.42, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#3a4148';
    ctx.beginPath();
    ctx.arc(cx, cy, d * 0.2, 0, Math.PI * 2);
    ctx.fill();
  }

  // Crates along the right-hand side of the floor
  const crateX = inX + bundleW + 2;
  const crateW = inW - bundleW - 2;
  const cs = Math.max(3, Math.min(crateW / 3, inH / 3));
  let slot = 0;
  for (const { type, count } of stockedLines(stock)) {
    for (let n = 0; n < count; n++) {
      const cols = Math.max(1, Math.floor(crateW / (cs + 1)));
      const row = Math.floor(slot / cols);
      const col = slot % cols;
      const cx = crateX + col * (cs + 1);
      const cy = inY + inH - (row + 1) * (cs + 1);
      if (cy < inY) { slot = -1; break; }
      ctx.fillStyle = type === 'pump' ? '#3f7f6a' : '#8a6b3f';
      ctx.fillRect(cx, cy, cs, cs);
      ctx.strokeStyle = 'rgba(25, 20, 12, 0.8)';
      ctx.lineWidth = 1;
      ctx.strokeRect(cx + 0.5, cy + 0.5, cs - 1, cs - 1);
      slot++;
    }
    if (slot < 0) break;
  }

  // Sign board over the door
  if (w > 40) {
    ctx.fillStyle = 'rgba(235, 240, 245, 0.95)';
    ctx.font = `bold ${Math.max(7, Math.min(13, h * 0.13))}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${formatMetres(stock.pipeMeters)} m`, 0, y0 - h * 0.04);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
}

/**
 * Render a switchyard component
 * Shows transformers, equipment, power line towers, and connection to grid
 * No bounding box - outdoor equipment layout
 *
 * When worldToScreenFn is provided (isometric mode), elements are rendered at their
 * world positions with perspective projection for proper 3D appearance.
 */
function renderSwitchyard(
  ctx: CanvasRenderingContext2D,
  switchyard: SwitchyardComponent,
  view: ViewState,
  plantState?: PlantState,
  worldToScreenFn?: WorldToScreenFn
): void {
  // Get MW to grid for display
  let mwToGrid = 0;
  if (plantState && switchyard.connectedGeneratorId) {
    const generator = plantState.components.get(switchyard.connectedGeneratorId);
    if (generator && generator.type === 'turbine-generator') {
      const tg = generator as TurbineGeneratorComponent;
      mwToGrid = (tg.power || 0) / 1e6;
    }
  }

  // In isometric mode with perspective projection, render elements individually
  // at their world positions for proper 3D depth effect
  if (worldToScreenFn) {
    renderSwitchyardPerspective(ctx, switchyard, worldToScreenFn, mwToGrid);
    return;
  }

  // Non-isometric (2D) mode - use original local-coordinate rendering
  const w = switchyard.width * view.zoom;
  const h = switchyard.height * view.zoom;

  // Shadow offset for grounded appearance
  const shadowOffsetX = 3;
  const shadowOffsetY = 3;
  const shadowColor = 'rgba(0, 0, 0, 0.3)';

  // Helper: draw a shadow ellipse under equipment
  const drawShadow = (x: number, y: number, width: number, height: number) => {
    ctx.fillStyle = shadowColor;
    ctx.beginPath();
    ctx.ellipse(x + shadowOffsetX, y + height / 2 + shadowOffsetY, width / 2 * 1.1, height * 0.15, 0, 0, Math.PI * 2);
    ctx.fill();
  };

  // Helper: draw a small transformer with shadow
  const drawTransformer = (x: number, y: number, scale: number) => {
    const tw = w * 0.08 * scale;
    const th = h * 0.15 * scale;

    // Shadow
    drawShadow(x, y, tw * 1.4, th);

    // Tank
    ctx.fillStyle = '#4a5a6a';
    ctx.fillRect(x - tw / 2, y - th / 2, tw, th);
    ctx.strokeStyle = '#3a4a5a';
    ctx.lineWidth = 1;
    ctx.strokeRect(x - tw / 2, y - th / 2, tw, th);
    // Cooling fins
    ctx.fillStyle = '#5a6a7a';
    ctx.fillRect(x - tw / 2 - tw * 0.15, y - th * 0.3, tw * 0.12, th * 0.6);
    ctx.fillRect(x + tw / 2 + tw * 0.03, y - th * 0.3, tw * 0.12, th * 0.6);
    // Bushings on top
    ctx.fillStyle = '#c9b896';
    for (let i = 0; i < 3; i++) {
      const bx = x - tw * 0.25 + i * tw * 0.25;
      ctx.fillRect(bx - w * 0.008, y - th / 2 - h * 0.04, w * 0.016, h * 0.04);
    }
  };

  // Helper: draw a small equipment box (breaker, disconnect, etc.) with shadow
  const drawEquipment = (x: number, y: number, type: 'breaker' | 'disconnect' | 'box') => {
    const size = w * 0.025;

    // Shadow
    const eqHeight = type === 'disconnect' ? size * 1.2 : size * 2;
    drawShadow(x, y, size, eqHeight * 0.5);

    if (type === 'breaker') {
      ctx.fillStyle = '#5a6a7a';
      ctx.fillRect(x - size / 2, y - size, size, size * 2);
      // Status light
      ctx.beginPath();
      ctx.arc(x, y - size * 0.5, size * 0.2, 0, Math.PI * 2);
      ctx.fillStyle = '#0f0';
      ctx.fill();
    } else if (type === 'disconnect') {
      ctx.fillStyle = '#c9b896';
      ctx.fillRect(x - size * 0.3, y - size * 1.2, size * 0.6, size * 1.2);
    } else {
      ctx.fillStyle = '#6a7a8a';
      ctx.fillRect(x - size / 2, y - size / 2, size, size);
    }
  };

  // Helper: draw a transmission tower with shadow
  const drawTower = (x: number, y: number, scale: number = 1) => {
    const tw = w * 0.04 * scale;
    const th = h * 0.18 * scale;

    // Shadow at base
    ctx.fillStyle = shadowColor;
    ctx.beginPath();
    ctx.ellipse(x + shadowOffsetX, y + th * 0.5 + shadowOffsetY, tw * 0.8, th * 0.08, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#444';
    // Tower legs (tapered)
    ctx.beginPath();
    ctx.moveTo(x - tw * 0.6, y + th * 0.5);
    ctx.lineTo(x + tw * 0.6, y + th * 0.5);
    ctx.lineTo(x + tw * 0.2, y - th * 0.5);
    ctx.lineTo(x - tw * 0.2, y - th * 0.5);
    ctx.closePath();
    ctx.fill();
    // Cross arms
    ctx.fillStyle = '#555';
    ctx.fillRect(x - tw, y - th * 0.4, tw * 2, th * 0.06);
    ctx.fillRect(x - tw * 0.8, y - th * 0.2, tw * 1.6, th * 0.05);
    // Insulators
    ctx.fillStyle = '#c9b896';
    for (let i = -1; i <= 1; i++) {
      ctx.fillRect(x + i * tw * 0.6 - w * 0.006, y - th * 0.4 - h * 0.02, w * 0.012, h * 0.025);
    }
  };

  // No background box - switchyard is outdoors
  // Equipment is drawn directly on the ground with shadows

  // Row 1: Transformers (left side)
  const txY1 = -h * 0.25;
  const txY2 = h * 0.15;
  drawTransformer(-w * 0.35, txY1, 1.2);  // Main transformer
  drawTransformer(-w * 0.35, txY2, 0.9);  // Aux transformer
  drawTransformer(-w * 0.15, txY1, 0.8);
  drawTransformer(-w * 0.15, txY2, 0.8);

  // Equipment in between
  drawEquipment(-w * 0.25, txY1, 'breaker');
  drawEquipment(-w * 0.25, txY2, 'breaker');
  drawEquipment(-w * 0.05, txY1, 'disconnect');
  drawEquipment(-w * 0.05, txY2, 'disconnect');
  drawEquipment(-w * 0.05, 0, 'box');
  drawEquipment(w * 0.02, txY1, 'breaker');
  drawEquipment(w * 0.02, txY2, 'breaker');

  // Bus bars (horizontal conductors)
  ctx.strokeStyle = '#808080';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-w * 0.4, txY1 - h * 0.12);
  ctx.lineTo(w * 0.1, txY1 - h * 0.12);
  ctx.moveTo(-w * 0.4, txY2 + h * 0.12);
  ctx.lineTo(w * 0.1, txY2 + h * 0.12);
  ctx.stroke();

  // Transmission towers in a row going to the right
  const towerCount = Math.max(switchyard.offsiteLines, 2);
  const towerSpacing = h * 0.25;
  const towerStartY = -((towerCount - 1) * towerSpacing) / 2;

  for (let i = 0; i < towerCount; i++) {
    const ty = towerStartY + i * towerSpacing;
    drawTower(w * 0.15, ty, 0.9);
    drawTower(w * 0.28, ty, 1.0);
  }

  // Lines connecting to towers
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1.5;
  for (let i = 0; i < towerCount; i++) {
    const ty = towerStartY + i * towerSpacing;
    ctx.beginPath();
    ctx.moveTo(w * 0.1, i < towerCount / 2 ? txY1 - h * 0.12 : txY2 + h * 0.12);
    ctx.lineTo(w * 0.15, ty - h * 0.07);
    ctx.lineTo(w * 0.28, ty - h * 0.08);
    ctx.lineTo(w * 0.42, ty);
    ctx.stroke();
  }

  // Grid label on the right
  ctx.font = `bold ${h * 0.09}px sans-serif`;
  ctx.fillStyle = '#666';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`Grid`, w * 0.35, -h * 0.4);
  ctx.font = `${h * 0.07}px sans-serif`;
  ctx.fillStyle = '#555';
  ctx.fillText(`(${switchyard.transmissionVoltage} kV)`, w * 0.35, -h * 0.28);

  // Arrow pointing to grid
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(w * 0.42, 0);
  ctx.lineTo(w * 0.48, 0);
  ctx.stroke();
  // Arrowhead
  ctx.beginPath();
  ctx.moveTo(w * 0.48, 0);
  ctx.lineTo(w * 0.45, -h * 0.03);
  ctx.lineTo(w * 0.45, h * 0.03);
  ctx.closePath();
  ctx.fillStyle = '#555';
  ctx.fill();

  // Display MW prominently
  ctx.font = `bold ${h * 0.14}px sans-serif`;
  ctx.fillStyle = mwToGrid > 0 ? '#4f4' : '#666';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${mwToGrid.toFixed(0)} MW`, -w * 0.25, h * 0.42);

  // Reliability indicator (positioned to the right of MW display)
  const reliabilityColors: Record<string, string> = {
    'standard': '#777',
    'enhanced': '#8a8',
    'highly-reliable': '#4a4'
  };
  ctx.fillStyle = reliabilityColors[switchyard.reliabilityClass] || '#777';
  ctx.font = `${h * 0.05}px sans-serif`;
  ctx.textAlign = 'left';
  ctx.fillText(switchyard.reliabilityClass.toUpperCase(), w * 0.05, h * 0.42);

  // Note: The dashed electrical connection to the generator is drawn in canvas.ts
  // using absolute screen coordinates (similar to controller wires)
}

/**
 * Render switchyard with perspective projection for isometric mode.
 * Elements at different world-Y positions get different scales for depth effect.
 */
function renderSwitchyardPerspective(
  ctx: CanvasRenderingContext2D,
  switchyard: SwitchyardComponent,
  worldToScreenFn: WorldToScreenFn,
  mwToGrid: number
): void {
  // Reset canvas transform to DPR-scaled identity
  // The canvas uses devicePixelRatio scaling (see CanvasRenderer.resize()),
  // so we need to preserve that scale while removing component transforms
  ctx.save();
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const worldW = switchyard.width;
  const worldH = switchyard.height;

  // Project at ground level (elevation 0) to match the footprint outline
  // The footprint is axis-aligned (no rotation) via renderGroundOutline
  const centerProj = worldToScreenFn(switchyard.position, 0);
  const baseZoom = centerProj.scale * 50;

  // Convert local coordinates to world coordinates (axis-aligned, no rotation)
  // This matches how renderGroundOutline calculates footprint corners
  const project = (localX: number, localY: number): WorldToScreenResult => {
    const worldPos = {
      x: switchyard.position.x + localX,
      y: switchyard.position.y + localY,
    };
    return worldToScreenFn(worldPos, 0);
  };

  const shadowColor = 'rgba(0, 0, 0, 0.3)';

  // Debug markers removed - we'll compute corners using WORLD coordinates directly
  // matching exactly how renderGroundOutline does it

  // Helper: draw a transformer at a world position
  const drawTransformer = (localX: number, localY: number, sizeScale: number) => {
    const proj = project(localX, localY);
    const zoom = proj.scale * 50;
    const tw = worldW * 0.08 * sizeScale * zoom;
    const th = worldH * 0.15 * sizeScale * zoom;

    // Shadow
    ctx.fillStyle = shadowColor;
    ctx.beginPath();
    ctx.ellipse(proj.pos.x + 3, proj.pos.y + 3, tw * 0.7 * 1.1, th * 0.15, 0, 0, Math.PI * 2);
    ctx.fill();

    // Tank
    ctx.fillStyle = '#4a5a6a';
    ctx.fillRect(proj.pos.x - tw / 2, proj.pos.y - th / 2, tw, th);
    ctx.strokeStyle = '#3a4a5a';
    ctx.lineWidth = 1;
    ctx.strokeRect(proj.pos.x - tw / 2, proj.pos.y - th / 2, tw, th);
    // Cooling fins
    ctx.fillStyle = '#5a6a7a';
    ctx.fillRect(proj.pos.x - tw / 2 - tw * 0.15, proj.pos.y - th * 0.3, tw * 0.12, th * 0.6);
    ctx.fillRect(proj.pos.x + tw / 2 + tw * 0.03, proj.pos.y - th * 0.3, tw * 0.12, th * 0.6);
    // Bushings on top
    ctx.fillStyle = '#c9b896';
    const bushingW = worldW * 0.008 * zoom;
    const bushingH = worldH * 0.04 * zoom;
    for (let i = 0; i < 3; i++) {
      const bx = proj.pos.x - tw * 0.25 + i * tw * 0.25;
      ctx.fillRect(bx - bushingW, proj.pos.y - th / 2 - bushingH, bushingW * 2, bushingH);
    }
  };

  // Helper: draw equipment at a world position
  const drawEquipment = (localX: number, localY: number, type: 'breaker' | 'disconnect' | 'box') => {
    const proj = project(localX, localY);
    const zoom = proj.scale * 50;
    const size = worldW * 0.025 * zoom;

    // Shadow
    const eqHeight = type === 'disconnect' ? size * 1.2 : size * 2;
    ctx.fillStyle = shadowColor;
    ctx.beginPath();
    ctx.ellipse(proj.pos.x + 3, proj.pos.y + eqHeight * 0.25 + 3, size * 0.55, eqHeight * 0.15, 0, 0, Math.PI * 2);
    ctx.fill();

    if (type === 'breaker') {
      ctx.fillStyle = '#5a6a7a';
      ctx.fillRect(proj.pos.x - size / 2, proj.pos.y - size, size, size * 2);
      // Status light
      ctx.beginPath();
      ctx.arc(proj.pos.x, proj.pos.y - size * 0.5, size * 0.2, 0, Math.PI * 2);
      ctx.fillStyle = '#0f0';
      ctx.fill();
    } else if (type === 'disconnect') {
      ctx.fillStyle = '#c9b896';
      ctx.fillRect(proj.pos.x - size * 0.3, proj.pos.y - size * 1.2, size * 0.6, size * 1.2);
    } else {
      ctx.fillStyle = '#6a7a8a';
      ctx.fillRect(proj.pos.x - size / 2, proj.pos.y - size / 2, size, size);
    }
  };

  // Helper: draw a transmission tower at a world position
  const drawTower = (localX: number, localY: number, sizeScale: number = 1) => {
    const proj = project(localX, localY);
    const zoom = proj.scale * 50;
    const tw = worldW * 0.04 * sizeScale * zoom;
    const th = worldH * 0.18 * sizeScale * zoom;

    // Shadow at base
    ctx.fillStyle = shadowColor;
    ctx.beginPath();
    ctx.ellipse(proj.pos.x + 3, proj.pos.y + th * 0.5 + 3, tw * 0.8, th * 0.08, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#444';
    // Tower legs (tapered)
    ctx.beginPath();
    ctx.moveTo(proj.pos.x - tw * 0.6, proj.pos.y + th * 0.5);
    ctx.lineTo(proj.pos.x + tw * 0.6, proj.pos.y + th * 0.5);
    ctx.lineTo(proj.pos.x + tw * 0.2, proj.pos.y - th * 0.5);
    ctx.lineTo(proj.pos.x - tw * 0.2, proj.pos.y - th * 0.5);
    ctx.closePath();
    ctx.fill();
    // Cross arms
    ctx.fillStyle = '#555';
    ctx.fillRect(proj.pos.x - tw, proj.pos.y - th * 0.4, tw * 2, th * 0.06);
    ctx.fillRect(proj.pos.x - tw * 0.8, proj.pos.y - th * 0.2, tw * 1.6, th * 0.05);
    // Insulators
    ctx.fillStyle = '#c9b896';
    const insW = worldW * 0.006 * zoom;
    const insH = worldH * 0.025 * zoom;
    for (let i = -1; i <= 1; i++) {
      ctx.fillRect(proj.pos.x + i * tw * 0.6 - insW, proj.pos.y - th * 0.4 - insH, insW * 2, insH);
    }
  };

  // Collect all elements with their depth (localY) for back-to-front sorting
  interface DrawCommand {
    depth: number;  // localY - higher = farther back
    draw: () => void;
  }
  const drawCommands: DrawCommand[] = [];

  // Row positions (in local/world coordinates, as fractions of height)
  const rowY1 = -worldH * 0.25;  // Back row
  const rowY2 = worldH * 0.15;   // Front row

  // Transformers
  drawCommands.push({ depth: rowY1, draw: () => drawTransformer(-worldW * 0.35, rowY1, 1.2) });
  drawCommands.push({ depth: rowY2, draw: () => drawTransformer(-worldW * 0.35, rowY2, 0.9) });
  drawCommands.push({ depth: rowY1, draw: () => drawTransformer(-worldW * 0.15, rowY1, 0.8) });
  drawCommands.push({ depth: rowY2, draw: () => drawTransformer(-worldW * 0.15, rowY2, 0.8) });

  // Equipment
  drawCommands.push({ depth: rowY1, draw: () => drawEquipment(-worldW * 0.25, rowY1, 'breaker') });
  drawCommands.push({ depth: rowY2, draw: () => drawEquipment(-worldW * 0.25, rowY2, 'breaker') });
  drawCommands.push({ depth: rowY1, draw: () => drawEquipment(-worldW * 0.05, rowY1, 'disconnect') });
  drawCommands.push({ depth: rowY2, draw: () => drawEquipment(-worldW * 0.05, rowY2, 'disconnect') });
  drawCommands.push({ depth: 0, draw: () => drawEquipment(-worldW * 0.05, 0, 'box') });
  drawCommands.push({ depth: rowY1, draw: () => drawEquipment(worldW * 0.02, rowY1, 'breaker') });
  drawCommands.push({ depth: rowY2, draw: () => drawEquipment(worldW * 0.02, rowY2, 'breaker') });

  // Transmission towers
  const towerCount = Math.max(switchyard.offsiteLines, 2);
  const towerSpacing = worldH * 0.25;
  const towerStartY = -((towerCount - 1) * towerSpacing) / 2;

  for (let i = 0; i < towerCount; i++) {
    const ty = towerStartY + i * towerSpacing;
    drawCommands.push({ depth: ty, draw: () => drawTower(worldW * 0.15, ty, 0.9) });
    drawCommands.push({ depth: ty, draw: () => drawTower(worldW * 0.28, ty, 1.0) });
  }

  // Sort back-to-front (smaller Y = farther back = draw first)
  drawCommands.sort((a, b) => a.depth - b.depth);

  // Draw all elements
  for (const cmd of drawCommands) {
    cmd.draw();
  }

  // Bus bars (horizontal conductors) - draw after sorting since they span multiple depths
  ctx.strokeStyle = '#808080';
  ctx.lineWidth = 2;
  // Back bus bar
  const busBackLeft = project(-worldW * 0.4, rowY1 - worldH * 0.12);
  const busBackRight = project(worldW * 0.1, rowY1 - worldH * 0.12);
  ctx.beginPath();
  ctx.moveTo(busBackLeft.pos.x, busBackLeft.pos.y);
  ctx.lineTo(busBackRight.pos.x, busBackRight.pos.y);
  ctx.stroke();
  // Front bus bar
  const busFrontLeft = project(-worldW * 0.4, rowY2 + worldH * 0.12);
  const busFrontRight = project(worldW * 0.1, rowY2 + worldH * 0.12);
  ctx.beginPath();
  ctx.moveTo(busFrontLeft.pos.x, busFrontLeft.pos.y);
  ctx.lineTo(busFrontRight.pos.x, busFrontRight.pos.y);
  ctx.stroke();

  // Lines connecting to towers
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1.5;
  for (let i = 0; i < towerCount; i++) {
    const ty = towerStartY + i * towerSpacing;
    const startY = i < towerCount / 2 ? rowY1 - worldH * 0.12 : rowY2 + worldH * 0.12;
    const p1 = project(worldW * 0.1, startY);
    const p2 = project(worldW * 0.15, ty - worldH * 0.07);
    const p3 = project(worldW * 0.28, ty - worldH * 0.08);
    const p4 = project(worldW * 0.42, ty);
    ctx.beginPath();
    ctx.moveTo(p1.pos.x, p1.pos.y);
    ctx.lineTo(p2.pos.x, p2.pos.y);
    ctx.lineTo(p3.pos.x, p3.pos.y);
    ctx.lineTo(p4.pos.x, p4.pos.y);
    ctx.stroke();
  }

  // Grid label on the right (use back-row y for placement)
  // Labels/readouts use the shared readout law so they stay legible longer
  const labelPos = project(worldW * 0.35, rowY1);
  const labelZoom = readoutScale(labelPos.scale) * 50;
  ctx.font = `bold ${worldH * 0.09 * labelZoom}px sans-serif`;
  ctx.fillStyle = '#666';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`Grid`, labelPos.pos.x, labelPos.pos.y);
  const voltPos = project(worldW * 0.35, rowY1 + worldH * 0.12);
  ctx.font = `${worldH * 0.07 * labelZoom}px sans-serif`;
  ctx.fillStyle = '#555';
  ctx.fillText(`(${switchyard.transmissionVoltage} kV)`, voltPos.pos.x, voltPos.pos.y);

  // Arrow pointing to grid (at center depth)
  const arrowStart = project(worldW * 0.42, 0);
  const arrowEnd = project(worldW * 0.48, 0);
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(arrowStart.pos.x, arrowStart.pos.y);
  ctx.lineTo(arrowEnd.pos.x, arrowEnd.pos.y);
  ctx.stroke();
  // Arrowhead
  const arrowH = worldH * 0.03 * baseZoom;
  ctx.beginPath();
  ctx.moveTo(arrowEnd.pos.x, arrowEnd.pos.y);
  ctx.lineTo(arrowEnd.pos.x - arrowH, arrowEnd.pos.y - arrowH);
  ctx.lineTo(arrowEnd.pos.x - arrowH, arrowEnd.pos.y + arrowH);
  ctx.closePath();
  ctx.fillStyle = '#555';
  ctx.fill();

  // Display MW prominently (at front-center)
  const mwPos = project(-worldW * 0.25, rowY2 + worldH * 0.27);
  const mwZoom = readoutScale(mwPos.scale) * 50;
  ctx.font = `bold ${worldH * 0.14 * mwZoom}px sans-serif`;
  ctx.fillStyle = mwToGrid > 0 ? '#4f4' : '#666';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${mwToGrid.toFixed(0)} MW`, mwPos.pos.x, mwPos.pos.y);

  // Reliability indicator (positioned to the right of MW display)
  const reliabilityColors: Record<string, string> = {
    'standard': '#777',
    'enhanced': '#8a8',
    'highly-reliable': '#4a4'
  };
  const relPos = project(worldW * 0.05, rowY2 + worldH * 0.27);
  const relZoom = readoutScale(relPos.scale) * 50;
  ctx.fillStyle = reliabilityColors[switchyard.reliabilityClass] || '#777';
  ctx.font = `${worldH * 0.05 * relZoom}px sans-serif`;
  ctx.textAlign = 'left';
  ctx.fillText(switchyard.reliabilityClass.toUpperCase(), relPos.pos.x, relPos.pos.y);

  // Restore the canvas transform
  ctx.restore();
}

function renderPorts(ctx: CanvasRenderingContext2D, component: PlantComponent, view: ViewState): void {
  // Small port indicators on components (larger interactive ports are in renderPortIndicators)
  for (const port of component.ports) {
    const px = port.position.x * view.zoom;
    const py = port.position.y * view.zoom;

    // Use direction-based colors: green for inlet, red for outlet, blue for bidirectional
    // Connected ports become gray
    let portColor: string;
    if (port.connectedTo) {
      portColor = COLORS.portConnected;
    } else if (port.direction === 'in') {
      portColor = COLORS.portInlet;
    } else if (port.direction === 'out') {
      portColor = COLORS.portOutlet;
    } else {
      portColor = COLORS.portBidirectional;
    }

    // Small port circles (arrows are drawn in renderPortIndicators for connect mode)
    const portRadius = 4;

    ctx.fillStyle = portColor;
    ctx.beginPath();
    ctx.arc(px, py, portRadius, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function getComponentBounds(component: PlantComponent, view: ViewState): { x: number; y: number; width: number; height: number } {
  // Return bounding box in local coordinates (pre-rotation)
  switch (component.type) {
    case 'tank': {
      const tankW = radiantRingOf(component)?.diameter ?? component.width;
      return {
        x: -tankW * view.zoom / 2 - 5,
        y: -component.height * view.zoom / 2 - 5,
        width: tankW * view.zoom + 10,
        height: component.height * view.zoom + 10,
      };
    }
    case 'pipe':
      return {
        x: -5,
        y: -component.diameter * view.zoom / 2 - 5,
        width: component.length * view.zoom + 10,
        height: component.diameter * view.zoom + 10,
      };
    case 'pump':
      // Upright RCP-style pump bounds
      // Layout: motor + coupling + casing + suction nozzle + inlet pipe
      const pumpScale = component.diameter * view.zoom * 1.3; // 30% bigger
      const pumpBodyHeight = pumpScale * (0.9 + 0.15 + 0.5 + 0.35); // motor + coupling + casing + nozzle = 1.9
      const pumpInletPipe = pumpScale * 0.3; // inlet pipe below nozzle
      const pumpBodyWidth = pumpScale * 0.75; // casing width
      const pumpVoluteBulge = pumpScale * 0.18;
      const pumpOutletPipe = pumpScale * 0.45;
      // Pumps always stand upright; orientation only mirrors the discharge side
      const pumpOrientation = (component as any).orientation || 'left-right';
      {
        // The pump is drawn centered on pumpBodyHeight, with inlet pipe extending below
        // So top is at -pumpBodyHeight/2, bottom is at pumpBodyHeight/2 + pumpInletPipe
        const pumpOutletOnLeft = pumpOrientation === 'right-left';
        const topY = -pumpBodyHeight / 2;
        const bottomY = pumpBodyHeight / 2 + pumpInletPipe;
        return {
          x: pumpOutletOnLeft
            ? -(pumpBodyWidth / 2 + pumpVoluteBulge + pumpOutletPipe) - 5
            : -pumpBodyWidth / 2 - 5,
          y: topY - 5,
          width: pumpBodyWidth + pumpVoluteBulge + pumpOutletPipe + 10,
          height: (bottomY - topY) + 10,
        };
      }
    case 'vessel':
      const r = (component.innerDiameter / 2 + component.wallThickness) * view.zoom;
      return {
        x: -r - 5,
        y: -component.height * view.zoom / 2 - 5,
        width: r * 2 + 10,
        height: component.height * view.zoom + 10,
      };
    case 'reactorVessel':
      const rvComp = component as ReactorVesselComponent;
      const rvR = (rvComp.innerDiameter / 2 + rvComp.wallThickness) * view.zoom;
      return {
        x: -rvR - 5,
        y: -rvComp.height * view.zoom / 2 - 5,
        width: rvR * 2 + 10,
        height: rvComp.height * view.zoom + 10,
      };
    case 'valve':
      const vd = component.diameter * view.zoom * 1.5;
      return {
        x: -vd / 2 - 5,
        y: -vd / 2 - 40,
        width: vd + 10,
        height: vd + 50,
      };
    case 'heatExchanger': {
      const hxComp = component as HeatExchangerComponent;
      const plenumLen = (hxComp.plenumLength || 0) * view.zoom;
      const hxIsHorizontal = hxComp.width > hxComp.height;
      const hxType = hxComp.hxType || 'utube';
      // U-tube has a semi-circular bulge at the U-bend end (same radius as shell)
      const bulgeRadius = hxIsHorizontal ? component.height * view.zoom / 2 : component.width * view.zoom / 2;
      const hasBulge = hxType === 'utube';

      if (hxIsHorizontal) {
        // Plenums extend left, bulge extends right for U-tube
        const rightExtent = hasBulge ? bulgeRadius : plenumLen;
        return {
          x: -component.width * view.zoom / 2 - plenumLen - 5,
          y: -component.height * view.zoom / 2 - 5,
          width: component.width * view.zoom + plenumLen + rightExtent + 10,
          height: component.height * view.zoom + 10,
        };
      } else {
        // Plenums extend bottom, bulge extends top for U-tube
        const topExtent = hasBulge ? bulgeRadius : plenumLen;
        return {
          x: -component.width * view.zoom / 2 - 5,
          y: -component.height * view.zoom / 2 - topExtent - 5,
          width: component.width * view.zoom + 10,
          height: component.height * view.zoom + plenumLen + topExtent + 10,
        };
      }
    }
    case 'turbine-generator':
      // Include generator on the right side
      const genR = component.height * view.zoom / 3;
      return {
        x: -component.width * view.zoom / 2 - 15,
        y: -component.height * view.zoom / 2 - 5,
        width: component.width * view.zoom + genR * 2 + 25,
        height: component.height * view.zoom + 10,
      };
    case 'turbine-driven-pump':
      return {
        x: -component.width * view.zoom / 2 - 5,
        y: -component.height * view.zoom / 2 - 5,
        width: component.width * view.zoom + 10,
        height: component.height * view.zoom + 20, // Extra for flow label
      };
    case 'condenser':
      return {
        x: -component.width * view.zoom / 2 - 5,
        y: -component.height * view.zoom / 2 - 5,
        width: component.width * view.zoom + 10,
        height: component.height * view.zoom + 35, // Extra for heat rejection label
      };
    case 'controller':
      return {
        x: -component.width * view.zoom / 2 - 5,
        y: -component.height * view.zoom / 2 - 5,
        width: component.width * view.zoom + 10,
        height: component.height * view.zoom + 10,
      };
    case 'switchyard':
      const sw = component as SwitchyardComponent;
      return {
        x: -sw.width * view.zoom / 2 - 5,
        y: -sw.height * view.zoom / 2 - 5,
        width: sw.width * view.zoom + 10,
        height: sw.height * view.zoom + 10,
      };
    case 'building':
      const bldg = component as BuildingComponent;
      // Calculate footprint dimensions
      let bldgWidth: number;
      let bldgDepth: number;
      if (bldg.shape === 'cylinder') {
        bldgWidth = (bldg.diameter || 40) * view.zoom;
        bldgDepth = bldgWidth * 0.5;  // Perspective compression
      } else {
        bldgWidth = (bldg.width || 40) * view.zoom;
        bldgDepth = (bldg.length || 40) * view.zoom * 0.5;
      }
      // Include both low wall footprint and back wall height
      const bldgHeight = bldg.height * view.zoom;
      return {
        x: -bldgWidth / 2 - bldgDepth * 0.3 - 5,  // Account for perspective side walls
        y: -bldgDepth / 2 - bldgHeight / 2 - 5,   // Back wall extends up
        width: bldgWidth + bldgDepth * 0.6 + 10,
        height: bldgDepth + bldgHeight / 2 + 10,
      };
    case 'pool': {
      const poolSide = ((component as PoolComponent).side || 12) * view.zoom;
      const poolDepth = ((component as PoolComponent).depth || 12) * view.zoom;
      return { x: -poolSide / 2, y: -poolDepth / 2, width: poolSide, height: poolDepth };
    }
    case 'warehouse': {
      const whW = ((component as WarehouseComponent).width || 6) * view.zoom;
      const whH = getComponentVisualHeight(component) * view.zoom;
      return { x: -whW / 2, y: -whH / 2, width: whW, height: whH };
    }
    case 'iceCondenser':
      return {
        x: -component.outerDiameter * view.zoom / 2 - 5, y: -component.height * view.zoom / 2 - 5,
        width: component.outerDiameter * view.zoom + 10, height: component.height * view.zoom + 10,
      };
    case 'recombiner':
    case 'separator':
      return {
        x: -component.width * view.zoom / 2 - 5, y: -component.height * view.zoom / 2 - 5,
        width: component.width * view.zoom + 10, height: component.height * view.zoom + 10,
      };
    case 'crossVessel':
      const cv = component as CrossVesselComponent;
      const cvLength = cv.length * view.zoom;
      const cvDiam = cv.outerDiameter * view.zoom;
      return {
        x: -cvLength / 2 - 5,
        y: -cvDiam / 2 - 5,
        width: cvLength + 10,
        height: cvDiam + 10,
      };
    default:
      return { x: -20, y: -20, width: 40, height: 40 };
  }
}

// Draw connection lines between ports
export function renderConnection(
  ctx: CanvasRenderingContext2D,
  fromPos: Point,
  toPos: Point,
  fluid: Fluid | undefined,
  view: ViewState
): void {
  const from = worldToScreen(fromPos, view);
  const to = worldToScreen(toPos, view);

  ctx.strokeStyle = fluid ? getFluidColor(fluid) : COLORS.steel;
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';

  ctx.beginPath();
  ctx.moveTo(from.x, from.y);

  // Simple curved connection
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2;
  ctx.quadraticCurveTo(midX, from.y, midX, midY);
  ctx.quadraticCurveTo(midX, to.y, to.x, to.y);

  ctx.stroke();
}

// Draw background grid
export function renderGrid(ctx: CanvasRenderingContext2D, view: ViewState, canvasWidth: number, canvasHeight: number): void {
  const gridSize = 1; // 1 meter grid
  const gridPx = gridSize * view.zoom;

  // Only draw if grid is visible enough
  if (gridPx < 10) return;

  // Calculate visible range
  const startX = Math.floor(-view.offsetX / gridPx) * gridPx;
  const startY = Math.floor(-view.offsetY / gridPx) * gridPx;
  const endX = canvasWidth - view.offsetX;
  const endY = canvasHeight - view.offsetY;

  ctx.beginPath();

  // Vertical lines
  for (let x = startX; x < endX; x += gridPx) {
    const screenX = x + view.offsetX;
    const isMajor = Math.abs(Math.round(x / gridPx) % 5) < 0.1;
    ctx.strokeStyle = isMajor ? COLORS.gridLineMajor : COLORS.gridLine;
    ctx.beginPath();
    ctx.moveTo(screenX, 0);
    ctx.lineTo(screenX, canvasHeight);
    ctx.stroke();
  }

  // Horizontal lines
  for (let y = startY; y < endY; y += gridPx) {
    const screenY = y + view.offsetY;
    const isMajor = Math.abs(Math.round(y / gridPx) % 5) < 0.1;
    ctx.strokeStyle = isMajor ? COLORS.gridLineMajor : COLORS.gridLine;
    ctx.beginPath();
    ctx.moveTo(0, screenY);
    ctx.lineTo(canvasWidth, screenY);
    ctx.stroke();
  }
}

// ============================================================================
// Flow Connection Arrows
// ============================================================================

/**
 * Get position for a flow connection arrow based on the flow connection and plant connections.
 * Returns the world position where an arrow should be drawn.
 * Uses actual port positions from plant connections for accurate positioning.
 */
function getFlowConnectionPosition(
  conn: { id?: string; fromNodeId: string; toNodeId: string; fromElevation?: number; toElevation?: number },
  nodeId: string,
  plantState: PlantState
): { position: Point; angle: number } | null {
  // Try to find the corresponding plant connection from the flow connection ID
  // Flow connection IDs are in the format "flow-{fromComponentId}-{toComponentId}"
  let plantConnection: Connection | undefined;
  let fromComponent: PlantComponent | undefined;
  let toComponent: PlantComponent | undefined;

  if (conn.id && conn.id.startsWith('flow-')) {
    const pc = findPlantConnectionForFlowId(conn.id, plantState);
    if (pc) {
      plantConnection = pc;
      fromComponent = plantState.components.get(pc.fromComponentId);
      toComponent = plantState.components.get(pc.toComponentId);
    }
  }

  // Determine if we're looking for the "from" or "to" end of the connection
  const isFrom = conn.fromNodeId === nodeId;

  // If we found the plant connection, use the actual port positions
  if (plantConnection && fromComponent && toComponent) {
    const component = isFrom ? fromComponent : toComponent;
    const portId = isFrom ? plantConnection.fromPortId : plantConnection.toPortId;

    // Find the port on the component
    if (component.ports) {
      const port = component.ports.find(p => p.id === portId);
      if (port) {
        // Calculate world position of the port
        const cos = Math.cos(component.rotation);
        const sin = Math.sin(component.rotation);
        const portWorldPos = {
          x: component.position.x + port.position.x * cos - port.position.y * sin,
          y: component.position.y + port.position.x * sin + port.position.y * cos,
        };

        // Determine arrow angle based on port direction or connection direction
        // Arrow should point in the direction of flow (from -> to)
        let angle = 0;
        if (port.direction === 'out') {
          // Outlet port - arrow points outward from component
          angle = Math.atan2(port.position.y, port.position.x) + component.rotation;
        } else if (port.direction === 'in') {
          // Inlet port - arrow points into component
          angle = Math.atan2(port.position.y, port.position.x) + component.rotation + Math.PI;
        } else {
          // Bidirectional - determine angle based on connection direction
          const otherComponent = isFrom ? toComponent : fromComponent;
          const dx = otherComponent.position.x - component.position.x;
          const dy = otherComponent.position.y - component.position.y;
          angle = Math.atan2(dy, dx);
          if (!isFrom) angle += Math.PI; // Reverse for "to" end
        }

        return { position: portWorldPos, angle };
      }
    }
  }

  // Fallback: find the component that corresponds to this flow node
  let component: PlantComponent | undefined;
  for (const [compId, comp] of plantState.components) {
    const simNodeId = (comp as { simNodeId?: string }).simNodeId;
    // Exact simNodeId match
    if (simNodeId === nodeId) {
      component = comp;
      break;
    }
    // For heat exchangers: node ID is "{componentId}-tube" (or "-tube-b2" for a
    // second bundle) or "{componentId}-shell"
    if (nodeId.startsWith(compId + '-') && (isHxTubeNodeId(nodeId) || nodeId.endsWith('-shell'))) {
      component = comp;
      break;
    }
    // Direct component ID match (for user-constructed plants where simNodeId may equal component ID)
    if (compId === nodeId) {
      component = comp;
      break;
    }
    // Note: If none of the above match, component remains null and we return null below
    // This is intentional - if we can't find the component, we shouldn't guess
  }

  if (!component) return null;

  // Get the elevation for this end of the connection (if specified)
  const elevation = isFrom ? conn.fromElevation : conn.toElevation;

  // Get component center and determine arrow position based on component type
  const center = component.position;
  let offset: Point = { x: 0, y: 0 };
  let angle = 0;

  // Component-type-specific fallback positioning
  if (component.type === 'pipe') {
    const pipe = component as PipeComponent;
    const cos = Math.cos(pipe.rotation);
    const sin = Math.sin(pipe.rotation);

    if (elevation !== undefined && Math.abs(sin) < 0.1) {
      const lengthPosition = pipe.length * 0.7;
      offset = { x: cos * lengthPosition, y: -20 };
      angle = -Math.PI / 2;
    } else if (isFrom) {
      offset = { x: cos * pipe.length, y: sin * pipe.length };
      angle = pipe.rotation;
    } else {
      offset = { x: 0, y: 0 };
      angle = pipe.rotation + Math.PI;
    }
  } else if (component.type === 'tank') {
    const tank = component as TankComponent;
    if (elevation !== undefined) {
      const normalizedElev = elevation / 10.0;
      const yOffset = tank.height * (0.5 - normalizedElev);
      offset = { x: 0, y: -yOffset };
      angle = isFrom ? Math.PI / 2 : -Math.PI / 2;
    } else {
      offset = { x: 0, y: -tank.height / 2 - 0.5 };
      angle = isFrom ? Math.PI / 2 : -Math.PI / 2;
    }
  } else if (component.type === 'vessel') {
    const vessel = component as VesselComponent;
    const r = vessel.innerDiameter / 2 + vessel.wallThickness + 0.5;
    offset = isFrom ? { x: r, y: -vessel.height / 4 } : { x: -r, y: -vessel.height / 4 };
    angle = isFrom ? 0 : Math.PI;
  } else if (component.type === 'heatExchanger') {
    const hx = component as HeatExchangerComponent;
    offset = isFrom ? { x: -hx.width / 2 - 0.5, y: hx.height / 3 } : { x: -hx.width / 2 - 0.5, y: -hx.height / 3 };
    angle = Math.PI;
  } else if (component.type === 'pump') {
    const pump = component as any;
    const r = (pump.diameter || 1) / 2 + 0.3;
    const orientation = pump.orientation || 'left-right';
    // Account for pump orientation (always upright, discharge to one side):
    // left-right: inlet bottom, outlet right
    // right-left: inlet bottom, outlet left (mirrored)
    if (orientation === 'right-left') {
      offset = isFrom ? { x: -r, y: 0 } : { x: 0, y: r };  // from=outlet(left), to=inlet(bottom)
      angle = isFrom ? Math.PI : Math.PI / 2;
    } else {
      offset = isFrom ? { x: r, y: 0 } : { x: 0, y: r };  // from=outlet(right), to=inlet(bottom)
      angle = isFrom ? 0 : Math.PI / 2;
    }
  } else if (component.type === 'valve') {
    const valve = component as any;
    const r = (valve.diameter || 0.5) / 2 + 0.3;
    offset = isFrom ? { x: r, y: 0 } : { x: -r, y: 0 };
    angle = isFrom ? 0 : Math.PI;
  } else if (component.type === 'condenser') {
    const cond = component as any;
    const w = (cond.width || 5) / 2 + 0.5;
    const h = (cond.height || 3) / 2;
    offset = isFrom ? { x: w, y: h * 0.5 } : { x: -w, y: -h * 0.5 };
    angle = isFrom ? 0 : Math.PI;
  } else if (component.type === 'turbine-generator' || component.type === 'turbine-driven-pump') {
    const turb = component as any;
    const length = turb.length || 10;
    offset = isFrom ? { x: length / 2 + 0.5, y: 0 } : { x: -length / 2 - 0.5, y: 0 };
    angle = isFrom ? 0 : Math.PI;
  }

  return {
    position: { x: center.x + offset.x, y: center.y + offset.y },
    angle,
  };
}

/**
 * Get world position of a port on a component.
 * Returns null if port not found.
 */
function getPortWorldPosition(component: PlantComponent, portId: string): Point | null {
  const port = component.ports?.find(p => p.id === portId);
  if (!port) return null;

  const cos = Math.cos(component.rotation);
  const sin = Math.sin(component.rotation);
  return {
    x: component.position.x + port.position.x * cos - port.position.y * sin,
    y: component.position.y + port.position.x * sin + port.position.y * cos,
  };
}

/**
 * Connection endpoint info returned by getConnectionScreenPos callback
 */
export interface ConnectionScreenEndpoints {
  fromPos: Point;
  toPos: Point;
  scale: number;  // Average scale factor for arrow sizing
}

/**
 * Render flow connection arrows showing actual mass flow rates from simulation.
 * Arrows are drawn at the midpoint of each connection in screen space,
 * pointing from the source port to the destination port.
 *
 * @param getConnectionScreenPos Optional callback to get adjusted connection endpoints
 *        accounting for elevation offsets (used in isometric mode)
 */
export function renderFlowConnectionArrows(
  ctx: CanvasRenderingContext2D,
  simState: SimulationState,
  plantState: PlantState,
  view: ViewState,
  getPortScreenPos?: (component: PlantComponent, port: { position: Point }) => { x: number; y: number; radius: number } | null,
  getConnectionScreenPos?: (fromComp: PlantComponent, toComp: PlantComponent, plantConn: Connection) => ConnectionScreenEndpoints | null,
  // Told where each arrow went, so a click on one can pick its flow path out
  onArrow?: (plantConn: Connection, x: number, y: number, size: number) => void,
  // Where each break is on screen (break-fx's anchors for this frame). A
  // break's arrow sits on its crack, pointing the way the discharge goes.
  breakAnchorFor?: (nodeId: string) => BreakAnchor | null,
  // The same for the hole a failed floor slab left, pointing up through it.
  // Absent (a plan, which has no up) = no arrow for those
  slabAnchorFor?: (flowId: string) => BreakAnchor | null
): void {
  for (const conn of simState.flowConnections) {
    if (conn.leak || conn.ventOf || conn.exhaust) continue;   // all over the building: no one place for an arrow
    const fromNode = simState.flowNodes.get(conn.fromNodeId);
    const toNode = simState.flowNodes.get(conn.toNodeId);
    if (!fromNode || !toNode) continue;

    // Skip tiny flows
    if (Math.abs(conn.massFlowRate) < 1) continue;

    // Find the plant connection to get port positions
    let fromScreenPos: Point | null = null;
    let toScreenPos: Point | null = null;
    let arrowScale = 1;
    // A flow path with no plant connection behind it (a break, an open
    // nozzle) is picked out through a stand-in - see standInFlowPath
    let standIn: Connection | undefined;

    if (conn.isBreakConnection) {
      // A break is a flow path like any other, but it has no ports: its
      // arrow hangs off the crack break-fx drew, leaving the way the spray
      // leaves (and pointing back in when the break is drawing air in). No
      // anchor = the burst component is not drawn this frame.
      const a = (isSlabFlow(conn, simState) ? slabAnchorFor?.(conn.id)
        : breakAnchorFor?.(conn.burstSourceNodeId ?? conn.fromNodeId)) ?? null;
      if (!a) continue;
      fromScreenPos = { x: a.x, y: a.y };
      toScreenPos = { x: a.x + Math.cos(a.angle) * 2 * a.span, y: a.y + Math.sin(a.angle) * 2 * a.span };
      arrowScale = a.scale;
      standIn = standInFlowPath(conn, simState, plantState);
    } else if (conn.openPort) {
      // An open nozzle faces what the component stands in, at the nozzle
      // itself: the arrow sits on the port, as a vent's does
      const comp = plantState.components.get(conn.openPort.componentId);
      const port = comp?.ports?.find(p => p.id === conn.openPort!.portId);
      if (!comp || !port) {
        console.error(`[renderFlowConnectionArrows] ${conn.id} opens ${conn.openPort.componentId}:` +
          `${conn.openPort.portId}, which is not in the plant`);
        continue;
      }
      if (getPortScreenPos) {
        const screen = getPortScreenPos(comp, port);
        if (!screen) continue;
        fromScreenPos = { x: screen.x, y: screen.y };
        arrowScale = screen.radius / 25;
      } else {
        const world = getPortWorldPosition(comp, port.id);
        if (!world) continue;
        fromScreenPos = worldToScreen(world, view);
      }
      toScreenPos = fromScreenPos;
      standIn = standInFlowPath(conn, simState, plantState);
    } else if (conn.id && conn.id.startsWith('flow-')) {
      const pc = findPlantConnectionForFlowId(conn.id, plantState);
      // From one level of an ice bed to the next: inside the one drawing
      if (!pc && iceLevelOwner(conn.fromNodeId) === iceLevelOwner(conn.toNodeId)) continue;
      if (pc) {
          const fromComponent = plantState.components.get(pc.fromComponentId);
          const toComponent = plantState.components.get(pc.toComponentId);

          // A vent or a break faces the ENVIRONMENT, which is not a component
          // and has no geometry: it sits at the very point of the port it
          // faces. Draw the arrow there, on the plant side, rather than
          // hunting for a second endpoint that does not exist.
          const plantSide = pc.toComponentId === ENVIRONMENT_NODE_ID ? fromComponent
            : pc.fromComponentId === ENVIRONMENT_NODE_ID ? toComponent
            : undefined;
          if (plantSide) {
            const portId = pc.toComponentId === ENVIRONMENT_NODE_ID ? pc.fromPortId : pc.toPortId;
            const port = plantSide.ports?.find(p => p.id === portId);
            if (port && getPortScreenPos) {
              const screen = getPortScreenPos(plantSide, port);
              if (screen) {
                fromScreenPos = { x: screen.x, y: screen.y };
                toScreenPos = fromScreenPos;
                arrowScale = screen.radius / 25;
              }
            } else if (port) {
              const world = getPortWorldPosition(plantSide, portId);
              if (world) {
                fromScreenPos = worldToScreen(world, view);
                toScreenPos = fromScreenPos;
              }
            }
          }

          if (fromComponent && toComponent) {
            // Try to use the connection screen position callback first (accounts for elevations)
            if (getConnectionScreenPos) {
              const endpoints = getConnectionScreenPos(fromComponent, toComponent, pc);
              if (endpoints) {
                fromScreenPos = endpoints.fromPos;
                toScreenPos = endpoints.toPos;
                arrowScale = endpoints.scale;
              }
            }

            // Fall back to port positions if callback not provided or failed
            if (!fromScreenPos || !toScreenPos) {
              const fromPort = fromComponent.ports?.find(p => p.id === pc.fromPortId);
              const toPort = toComponent.ports?.find(p => p.id === pc.toPortId);

              if (fromPort && toPort) {
                if (getPortScreenPos) {
                  // Use the canvas's port screen position calculation (isometric mode)
                  const fromPortScreen = getPortScreenPos(fromComponent, fromPort);
                  const toPortScreen = getPortScreenPos(toComponent, toPort);
                  if (fromPortScreen && toPortScreen) {
                    fromScreenPos = { x: fromPortScreen.x, y: fromPortScreen.y };
                    toScreenPos = { x: toPortScreen.x, y: toPortScreen.y };
                    // Port radius is Math.max(6, scale * 25), so radius/25 ≈ perspective scale
                    // Average the two port scales for the arrow
                    arrowScale = (fromPortScreen.radius + toPortScreen.radius) / 2 / 25;
                  }
                } else {
                  // Standard 2D mode - use world to screen conversion
                  const fromWorldPos = getPortWorldPosition(fromComponent, pc.fromPortId);
                  const toWorldPos = getPortWorldPosition(toComponent, pc.toPortId);
                  if (fromWorldPos && toWorldPos) {
                    fromScreenPos = worldToScreen(fromWorldPos, view);
                    toScreenPos = worldToScreen(toWorldPos, view);
                  }
                }
              }
            }
          }
      }
    }

    // If we couldn't find port positions, use old method (log error)
    if (!fromScreenPos || !toScreenPos) {
      console.error(`[renderFlowConnectionArrows] Could not find port positions for ${conn.id}, using fallback`);
      const arrowInfo = getFlowConnectionPosition(conn, conn.fromNodeId, plantState);
      if (!arrowInfo) continue;

      // In fallback mode, just use world to screen (no perspective)
      fromScreenPos = worldToScreen(arrowInfo.position, view);
      toScreenPos = fromScreenPos;
    }

    const arrow = drawFlowArrow(ctx, simState, conn, fromScreenPos, toScreenPos, getPortScreenPos ? readoutScale(arrowScale) : 1);
    if (onArrow && arrow) {
      const drawnFor = standIn ?? findPlantConnectionForFlowId(conn.id, plantState);
      if (drawnFor) onArrow(drawnFor, arrow.x, arrow.y, arrow.size);
    }
  }
}

/**
 * One flow path's arrow, midway between two screen points and pointing from
 * the first to the second (back again when the flow is negative), with its
 * flow rate. `perspectiveMultiplier` is the readout scale there. Returns
 * where it went.
 */
export function drawFlowArrow(
  ctx: CanvasRenderingContext2D,
  simState: SimulationState,
  conn: SimulationState['flowConnections'][number],
  fromScreenPos: Point,
  toScreenPos: Point,
  perspectiveMultiplier: number
): { x: number; y: number; size: number } | null {
  const fromNode = simState.flowNodes.get(conn.fromNodeId);
  const toNode = simState.flowNodes.get(conn.toNodeId);
  if (!fromNode || !toNode) return null;

  // Calculate midpoint in screen space
  const screenPos: Point = {
    x: (fromScreenPos.x + toScreenPos.x) / 2,
    y: (fromScreenPos.y + toScreenPos.y) / 2,
  };

  // Calculate angle from "from" to "to" in screen space
  const dx = toScreenPos.x - fromScreenPos.x;
  const dy = toScreenPos.y - fromScreenPos.y;
  let angle = Math.atan2(dy, dx);

  // Reverse direction for negative flow
  if (conn.massFlowRate < 0) {
    angle += Math.PI;
  }

  // Flow velocity from the upstream node's bulk density: erosion/vibration
  // territory earns a pulsing halo around the arrow (orange = high, red =
  // very high or choked). Thresholds sit above normal full-power service
  // (PWR primary legs run 15-18 m/s liquid; main steam ~40-60 m/s) so the
  // halo means "beyond design practice", not "operating".
  const upstream = conn.massFlowRate >= 0 ? fromNode : toNode;
  // bulk density must include NCG mass or gas loops (He plants) divide by ~0
  const upstreamMass = upstream.fluid.mass +
    (upstream.fluid.ncg ? ncgTotalMass(upstream.fluid.ncg) : 0);
  const rho = upstream.volume > 0 ? upstreamMass / upstream.volume : 0;
  const velocity = rho > 0 && conn.flowArea > 0
    ? Math.abs(conn.massFlowRate) / (rho * conn.flowArea)
    : 0;

  // Arrow size goes as the square root of the flow:
  // 0 kg/s -> 8px, 10000 kg/s -> 80px (sqrt(10000) = 100, so 8 + 100*0.72 = 80).
  // Salt and metal go by their volume, or a loop of lead is nothing but arrows.
  const massFlow = Math.min(10000, Math.abs(conn.massFlowRate) / Math.max(1, rho / 1000));
  const arrowSize = (8 + Math.sqrt(massFlow) * 0.72) * perspectiveMultiplier;

  const [warnVel, dangerVel] =
    upstream.fluid.phase === 'liquid' ? [20, 35] :
    upstream.fluid.phase === 'vapor' ? [90, 180] : [30, 60];
  const choked = conn.isChoked === true;
  const overVel = choked || velocity >= warnVel;
  if (overVel) {
    const severe = choked || velocity >= dangerVel;
    const pulse = 0.35 + 0.45 * Math.abs(Math.sin(Date.now() / 200));
    ctx.save();
    ctx.beginPath();
    ctx.arc(screenPos.x, screenPos.y, arrowSize * 1.15 + 4, 0, Math.PI * 2);
    ctx.strokeStyle = severe
      ? `rgba(255, 60, 40, ${pulse.toFixed(3)})`
      : `rgba(255, 170, 0, ${pulse.toFixed(3)})`;
    ctx.lineWidth = 3 * perspectiveMultiplier;
    ctx.stroke();
    ctx.restore();
  }

  // Draw arrow
  ctx.save();
  ctx.translate(screenPos.x, screenPos.y);
  ctx.rotate(angle);

  // Arrow color: green for positive flow, red for negative flow
  if (conn.massFlowRate >= 0) {
    ctx.fillStyle = 'rgba(100, 255, 100, 0.9)';
  } else {
    ctx.fillStyle = 'rgba(255, 100, 100, 0.9)';
  }

  // Draw arrow shape
  ctx.beginPath();
  ctx.moveTo(arrowSize, 0);
  ctx.lineTo(-arrowSize / 2, -arrowSize / 2);
  ctx.lineTo(-arrowSize / 4, 0);
  ctx.lineTo(-arrowSize / 2, arrowSize / 2);
  ctx.closePath();
  ctx.fill();

  // Draw outline
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.restore();

  // Draw flow rate label
  ctx.save();
  const fontSize = 10 * perspectiveMultiplier;
  ctx.font = `${fontSize}px monospace`;
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2 * perspectiveMultiplier;
  ctx.textAlign = 'center';
  const label = `${conn.massFlowRate.toFixed(0)} kg/s`;
  // Position label above or below the arrow based on angle
  const labelOffset = arrowSize + 8 * perspectiveMultiplier;
  const labelX = screenPos.x;
  const labelY = screenPos.y - labelOffset;
  ctx.strokeText(label, labelX, labelY);
  ctx.fillText(label, labelX, labelY);
  // High-velocity connections also print the velocity so the halo is
  // self-explanatory
  if (overVel) {
    const velLabel = choked ? `CHOKED ${velocity.toFixed(0)} m/s` : `${velocity.toFixed(0)} m/s`;
    ctx.fillStyle = choked || velocity >= dangerVel ? '#c22' : '#a60';
    ctx.strokeText(velLabel, labelX, labelY + fontSize + 2);
    ctx.fillText(velLabel, labelX, labelY + fontSize + 2);
  }
  ctx.restore();
  return { x: screenPos.x, y: screenPos.y, size: arrowSize };
}

// ============================================================================
// Pressure Gauges
// ============================================================================

/**
 * Render pressure dial gauges on flow nodes
 * Each gauge is attached to the top-center of its component with a thin black stem
 */
/**
 * The plant connection a simulation flow connection was built from.
 *
 * Names come from the factory's own rule (assignFlowConnectionIds), so two
 * connections between the same pair of components - a feedwater header
 * feeding two tube bundles of one exchanger - map back to the right one
 * instead of both resolving to whichever appears first. Cached against the
 * connection list, which only changes when the plant is edited.
 */
let flowIdCache: { connections: readonly Connection[]; length: number; ids: string[] } | undefined;

function flowConnectionIds(plantState: PlantState): string[] {
  // The LENGTH is part of the key, not just the array's identity: the
  // construction manager pushes onto (and splices out of) the existing array
  // rather than replacing it, so a connection added while the plant is on
  // screen leaves an array-identical but stale cache - the new run then has
  // no plant connection to draw against, and every frame logs that it cannot
  // find its port positions.
  if (flowIdCache?.connections !== plantState.connections ||
      flowIdCache.length !== plantState.connections.length) {
    flowIdCache = {
      connections: plantState.connections,
      length: plantState.connections.length,
      ids: assignFlowConnectionIds(plantState.connections),
    };
  }
  return flowIdCache.ids;
}

/** The simulation flow connection id a plant connection was built into. */
export function flowConnectionIdForPlantConnection(
  connection: Connection,
  plantState: PlantState
): string | undefined {
  const ids = flowConnectionIds(plantState);
  const idx = plantState.connections.indexOf(connection);
  if (idx >= 0) return ids[idx];
  return standInFlowIds.get(connection)?.flowId;
}

// ----------------------------------------------------------------------------
// Flow paths with no plant connection behind them
// ----------------------------------------------------------------------------

type FlowConnectionRecord = SimulationState['flowConnections'][number];

/** What a stand-in stands in for. */
export interface StandInInfo {
  flowId: string;
  /** 'break': a burst's opening; 'open': a nozzle left with nothing piped to it. */
  kind: 'break' | 'open';
}

const standIns = new Map<string, Connection>();
const standInFlowIds = new WeakMap<Connection, StandInInfo>();

/**
 * A plant-shaped Connection for a simulation flow path the plant never
 * declared: a break (the burst operator opens it) or a nozzle the factory
 * opened to whatever the component stands in. It exists so the views can
 * treat those like any other flow path - an arrow that can be clicked, a
 * ring and a label - through the same Connection-keyed code. One object per
 * flow id, so selection (an identity test) survives from frame to frame;
 * its geometry fields are refreshed from the simulation on every call.
 *
 * It is never in `plantState.connections`: nothing can edit or delete it,
 * and `standInInfo` is how callers tell.
 */
export function standInFlowPath(
  conn: FlowConnectionRecord,
  simState: SimulationState,
  plantState: PlantState
): Connection {
  const componentOf = (nodeId: string): string =>
    nodeId === ENVIRONMENT_NODE_ID ? ENVIRONMENT_NODE_ID
      : findComponentForFlowNode(nodeId, plantState)?.id ?? nodeId;
  const kind: StandInInfo['kind'] = conn.isBreakConnection ? 'break' : 'open';

  let fromComponentId: string, fromPortId: string, toComponentId: string, toPortId: string;
  if (kind === 'break') {
    const source = conn.burstSourceNodeId ?? conn.fromNodeId;
    fromComponentId = simState.burstStates?.get(source)?.componentId ?? componentOf(source);
    fromPortId = 'break';
    toComponentId = componentOf(conn.toNodeId);
    toPortId = toComponentId === ENVIRONMENT_NODE_ID ? 'environment' : 'break';
  } else {
    const open = conn.openPort!;
    const fromIsOpen = componentOf(conn.fromNodeId) === open.componentId;
    fromComponentId = componentOf(conn.fromNodeId);
    toComponentId = componentOf(conn.toNodeId);
    const facing = (id: string) => id === ENVIRONMENT_NODE_ID ? 'environment' : 'open nozzle';
    fromPortId = fromIsOpen ? open.portId : facing(fromComponentId);
    toPortId = fromIsOpen ? facing(toComponentId) : open.portId;
  }

  let c = standIns.get(conn.id);
  if (!c) {
    c = { fromComponentId, fromPortId, toComponentId, toPortId };
    standIns.set(conn.id, c);
    standInFlowIds.set(c, { flowId: conn.id, kind });
  }
  c.fromComponentId = fromComponentId;
  c.fromPortId = fromPortId;
  c.toComponentId = toComponentId;
  c.toPortId = toPortId;
  c.flowArea = conn.flowArea;
  c.length = conn.length;
  c.fromElevation = conn.fromElevation;
  c.toElevation = conn.toElevation;
  c.fromOpeningHeight = conn.fromOpeningHeight;
  return c;
}

/** Set when `conn` is a stand-in (see standInFlowPath), else undefined. */
export function standInInfo(conn: Connection | null | undefined): StandInInfo | undefined {
  return conn ? standInFlowIds.get(conn) : undefined;
}

export function findPlantConnectionForFlowId(flowId: string, plantState: PlantState): Connection | undefined {
  const idx = flowConnectionIds(plantState).indexOf(flowId);
  return idx >= 0 ? plantState.connections[idx] : undefined;
}

/**
 * Find the visual component corresponding to a flow node.
 * Matches by simNodeId, heat-exchanger tube/shell suffix, or direct ID.
 */
export function findComponentForFlowNode(nodeId: string, plantState: PlantState): PlantComponent | undefined {
  for (const [compId, comp] of plantState.components) {
    const simNodeId = (comp as { simNodeId?: string }).simNodeId;
    // Exact simNodeId match
    if (simNodeId === nodeId) return comp;
    // For heat exchangers: node ID is "{componentId}-tube" (or "-tube-b2" for a
    // second bundle) or "{componentId}-shell"
    // For cross-vessels: "{componentId}-inner" (hot duct) or "{componentId}-annulus"
    if (nodeId.startsWith(compId + '-') &&
        (isHxTubeNodeId(nodeId) || nodeId.endsWith('-shell') ||
         nodeId.endsWith('-inner') || nodeId.endsWith('-annulus'))) {
      return comp;
    }
    // Direct component ID match (for user-constructed plants where simNodeId may equal component ID)
    if (compId === nodeId) return comp;
  }
  return undefined;
}

/** The component a flow node's gauges hang off: its own, or the reactor vessel a core region sits in. */
function gaugeBoundsComponent(component: PlantComponent, plantState: PlantState): PlantComponent {
  const containedBy = (component as { containedBy?: string }).containedBy;
  const parent = containedBy ? plantState.components.get(containedBy) : undefined;
  return parent && parent.type === 'reactorVessel' ? parent : component;
}

/**
 * Every flow node that can carry a gauge, grouped by the component its
 * gauges hang off (gaugeBoundsComponent). The views draw each group right
 * after that component, at its depth, so whatever stands in front of the
 * component hides its gauges too.
 */
export function gaugeNodesByComponent(simState: SimulationState, plantState: PlantState): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const nodeId of simState.flowNodes.keys()) {
    const component = findComponentForFlowNode(nodeId, plantState);
    if (!component) continue;
    const id = gaugeBoundsComponent(component, plantState).id;
    let list = out.get(id);
    if (!list) { list = []; out.set(id, list); }
    list.push(nodeId);
  }
  return out;
}

/**
 * The design pressure (bar) a given flow node's gauge should measure against.
 * Handles ratings that don't live on the component's top-level pressureRating:
 *  - heat exchangers: tube-side vs shell-side nodes have separate ratings
 *  - core barrels / contained regions with no own rating: inherit the parent
 * Returns undefined when nothing has a rating (gauge falls back to abs scale).
 */
export function resolveDesignPressureBar(
  component: PlantComponent,
  nodeId: string,
  plantState: PlantState
): number | undefined {
  const c = component as Record<string, any>;
  if (component.type === 'heatExchanger') {
    if (nodeId.includes('shell') || nodeId.includes('secondary')) {
      return c.shellPressureRating ?? c.pressureRating;
    }
    return c.tubePressureRating ?? c.pressureRating;
  }
  if (c.pressureRating !== undefined) return c.pressureRating;
  // No own rating (e.g. a core barrel): inherit the container's
  const containedBy = c.containedBy as string | undefined;
  if (containedBy) {
    const parent = plantState.components.get(containedBy) as Record<string, any> | undefined;
    if (parent?.pressureRating !== undefined) return parent.pressureRating;
  }
  return undefined;
}

/**
 * The ABSOLUTE pressure (bar) at which a node reaches the design rating given,
 * which is the figure a readout showing absolute pressure has to compare
 * against.
 *
 * A rating is a gauge figure - wall-sizing.ts sizes every wall from the
 * differential it carries - so the rating alone is not the number on the dial.
 * On a vessel standing in air it is worth a bar and nothing turns on it. Where
 * there is a real pressure on the OUTSIDE it decides what the dial says: a
 * cavity rated 0.88 bar gauge sat permanently in its own redline while holding
 * nothing but air, and an SG tube at 165 bar inside a 60 bar helium shell read
 * 82% of its 200 bar rating while the wall carried 53%.
 *
 * The external pressure comes from the same place the burst check takes it
 * (burst-operator.ts externalPressureForNode, which resolves the shell around
 * a nested boundary from the node's own wall), so the dial and the rupture
 * agree about when a wall is at its rating.
 */
export function designPressureAbsBar(
  node: FlowNode, ratingBar: number, simState: SimulationState
): number {
  return ratingBar + externalPressureForNode(node, simState) / 1e5;
}

/**
 * A gauge reading to three significant figures, without trailing zeros and
 * without exponent notation: 154.23 -> "154", 9.204 -> "9.2", 0.0517 -> "0.0517".
 */
export function formatGaugeValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0';
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  const decimals = Math.max(0, 2 - magnitude);
  const rounded = Number(value.toPrecision(3));
  if (decimals === 0) return rounded.toFixed(0);
  return rounded.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

export function renderPressureGauge(
  ctx: CanvasRenderingContext2D,
  simState: SimulationState,
  plantState: PlantState,
  view: ViewState,
  getScreenBounds?: (component: PlantComponent) => { topCenter: Point; scale: number; width?: number } | null,
  nodeIds?: Iterable<string>
): void {
  // Draw a pressure gauge for each flow node that has a corresponding visual
  // component - or for `nodeIds` only, one component's (gaugeNodesByComponent)
  for (const nodeId of nodeIds ?? simState.flowNodes.keys()) {
    const node = simState.flowNodes.get(nodeId);
    if (!node) continue;
    // Find the component that corresponds to this flow node
    const component = findComponentForFlowNode(nodeId, plantState);
    if (!component) continue;

    // Check if this component is contained by a reactor vessel - if so, use the parent vessel's geometry
    const containedBy = (component as { containedBy?: string }).containedBy;
    let parentVessel: PlantComponent | undefined;
    if (containedBy) {
      parentVessel = plantState.components.get(containedBy);
    }

    // Determine which component to get bounds from
    const boundsComponent = (parentVessel && parentVessel.type === 'reactorVessel') ? parentVessel : component;

    // Get screen position from the canvas's screen bounds calculator
    let stemBottomPos: Point;
    let gaugePos: Point;
    let gaugeScale = 1;
    const stemLengthPx = 25; // Fixed stem length in pixels

    if (getScreenBounds) {
      // Use the screen bounds from canvas (works correctly in both 2D and perspective modes)
      const screenBounds = getScreenBounds(boundsComponent);
      if (!screenBounds) continue;

      gaugeScale = readoutScale(screenBounds.scale);

      // Buildings are large structures - make their pressure gauge 2x bigger
      if (component.type === 'building') {
        gaugeScale *= 2;
      }

      let gaugeX = screenBounds.topCenter.x;
      let topY = screenBounds.topCenter.y;

      // For reactor vessel sub-components, offset the X position to separate the two gauges
      if (parentVessel && parentVessel.type === 'reactorVessel') {
        const rv = parentVessel as ReactorVesselComponent;
        // Core region id: '-inside' suffix (legacy) or the vessel's coreBarrelId (new)
        const isInsideBarrel = component.id.includes('-inside') || component.id === rv.coreBarrelId;
        const gaugeOffsetX = rv.innerDiameter * view.zoom * gaugeScale * (isInsideBarrel ? -0.15 : 0.15);
        gaugeX = screenBounds.topCenter.x + gaugeOffsetX;
        // Also offset the core gauge down slightly
        if (isInsideBarrel) {
          topY = screenBounds.topCenter.y + 10 * gaugeScale;
        }
      }

      // Cross-vessels carry two flow nodes (inner hot duct + annulus): separate
      // the clusters along the vessel, annulus toward one end and the inner
      // duct's toward the other, inner slightly lower (same idea as the RPV)
      if (component.type === 'crossVessel') {
        const cv = component as CrossVesselComponent;
        const isInnerDuct = nodeId.endsWith('-inner');
        gaugeX = screenBounds.topCenter.x + cv.length * view.zoom * gaugeScale * (isInnerDuct ? 0.15 : -0.15);
        if (isInnerDuct) {
          topY = screenBounds.topCenter.y + 10 * gaugeScale;
        }
      }

      // A ring of panels round another component (drawnRingDiameter) is drawn
      // where that component stands, so its gauge comes off the ring's side,
      // clear of it by its own radius, rather than its centre, where it
      // would sit on (and behind) the other one's
      if (drawnRingDiameter(component as never) !== undefined && screenBounds.width !== undefined) {
        gaugeX = screenBounds.topCenter.x - screenBounds.width / 2 - 20 * gaugeScale;
      }

      stemBottomPos = { x: gaugeX, y: topY };
      gaugePos = { x: gaugeX, y: topY - stemLengthPx * gaugeScale };
    } else {
      // No getScreenBounds callback - this shouldn't happen in normal operation
      console.error(`[renderPressureGauge] No getScreenBounds callback provided for ${boundsComponent.id}`);
      const bounds = getComponentBounds(boundsComponent, view);
      const screenCenter = worldToScreen(boundsComponent.position, view);
      const topY = screenCenter.y + bounds.y;
      const gaugeX = screenCenter.x;
      stemBottomPos = { x: gaugeX, y: topY };
      gaugePos = { x: gaugeX, y: topY - stemLengthPx };
    }

    const gaugeRadius = DIAL_RADIUS * gaugeScale;

    // Draw stem from top of component to gauge
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(stemBottomPos.x, stemBottomPos.y);
    ctx.lineTo(gaugePos.x, gaugePos.y + gaugeRadius); // Connect to bottom of gauge
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 3 * gaugeScale;
    ctx.stroke();
    ctx.restore();

    drawPressureDial(ctx, simState, plantState, component, node, gaugePos.x, gaugePos.y, gaugeScale);
  }
}

/** A pressure dial's radius at scale 1 (px). */
export const DIAL_RADIUS = 20;

/** The dial itself, centred on a point: a node's pressure against its component's design pressure. */
export function drawPressureDial(
  ctx: CanvasRenderingContext2D, simState: SimulationState, plantState: PlantState,
  component: PlantComponent, node: FlowNode, x: number, y: number, gaugeScale: number
): void {
  // Gauge parameters - scale with perspective
  const gaugeRadius = DIAL_RADIUS * gaugeScale;
  const maxPressure = 220e5; // 220 bar in Pa

  // node.fluid.pressure is already TOTAL pressure (steam + NCG) from constraint operator
  // No need to add NCG again - it was added in FluidStateConstraintOperator
  const totalPressure = node.fluid.pressure;
  const pressureBar = totalPressure / 1e5; // Convert to bar

  // Calculate the angle for the current pressure (arc goes from -135° to +135°, i.e., 270° total)
  const startAngle = -Math.PI * 0.75; // -135°
  const totalArcAngle = Math.PI * 1.5; // 270°

  // Fill fraction: gauge full scale is 4/3 of the component's DESIGN pressure,
  // so design pressure reads at 3/4 full and the final quarter (design -> 4/3
  // design) is a redline over-pressure zone. Without a rating, fall back to the
  // old absolute 0-220 bar scale.
  // The rating is GAUGE; the dial reads absolute, so the design point on it
  // is the rating plus whatever is pressing on the outside
  const ratingBar = resolveDesignPressureBar(component, node.id, plantState);
  const designBar = (ratingBar && ratingBar > 0)
    ? designPressureAbsBar(node, ratingBar, simState)
    : undefined;
  const REDLINE_START = 0.75; // fraction of the arc where design pressure sits
  const pressureFraction = (designBar && designBar > 0)
    ? Math.min(1, Math.max(0, (pressureBar / designBar) * REDLINE_START))
    : Math.min(1, Math.max(0, totalPressure / maxPressure));
  const currentAngle = startAngle + pressureFraction * totalArcAngle;

  // Draw the gauge
  ctx.save();
  ctx.translate(x, y);

  // Draw gauge background
  ctx.beginPath();
  ctx.arc(0, 0, gaugeRadius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(20, 22, 28, 0.95)';
  ctx.fill();
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1.5 * gaugeScale;
  ctx.stroke();

  // Draw background arc. When the component has a design rating, the normal
  // band (0 .. design = 0..3/4 of the arc) is dark gray and the last quarter
  // (design .. 4/3 design) is a dark-red REDLINE zone.
  const arcWidth = 4 * gaugeScale;
  const arcRadius = gaugeRadius - arcWidth / 2 - 1;
  if (designBar && designBar > 0) {
    const redlineAngle = startAngle + REDLINE_START * totalArcAngle;
    // Normal band
    ctx.beginPath();
    ctx.arc(0, 0, arcRadius, startAngle, redlineAngle);
    ctx.strokeStyle = '#333';
    ctx.lineWidth = arcWidth;
    ctx.lineCap = 'butt';
    ctx.stroke();
    // Redline band (dark red)
    ctx.beginPath();
    ctx.arc(0, 0, arcRadius, redlineAngle, startAngle + totalArcAngle);
    ctx.strokeStyle = '#5a1414';
    ctx.lineWidth = arcWidth;
    ctx.lineCap = 'butt';
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(0, 0, arcRadius, startAngle, startAngle + totalArcAngle);
    ctx.strokeStyle = '#333';
    ctx.lineWidth = arcWidth;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  // Draw colored arc up to current pressure
  // Color transitions based on typical reactor pressure ranges:
  // Red (<1 bar) - vacuum/loss of pressure
  // Green (1-40 bar) - normal low pressure range
  // Yellow (40-80 bar) - BWR/secondary pressures
  // White (80-160 bar) - normal PWR primary range
  // Orange (160+ bar) - high pressure
  if (pressureFraction > 0) {
    // Determine color based on pressure
    let arcColor: string;
    if (pressureBar < 1) {
      arcColor = '#c44'; // Red - vacuum/low
    } else if (pressureBar < 40) {
      arcColor = '#4c4'; // Green - normal low
    } else if (pressureBar < 80) {
      arcColor = '#cc4'; // Yellow - BWR/secondary
    } else if (pressureBar < 160) {
      arcColor = '#ddd'; // White - normal PWR primary
    } else {
      arcColor = '#c84'; // Orange - high
    }

    ctx.beginPath();
    ctx.arc(0, 0, arcRadius, startAngle, currentAngle);
    ctx.strokeStyle = arcColor;
    ctx.lineWidth = arcWidth;
    ctx.lineCap = 'butt';
    ctx.stroke();
  }

  // Over design pressure: flash the gauge ring red so the redline can't be
  // missed even when zoomed out
  if (designBar && designBar > 0 && pressureBar > designBar) {
    const pulse = 0.45 + 0.55 * Math.abs(Math.sin(Date.now() / 180));
    ctx.beginPath();
    ctx.arc(0, 0, gaugeRadius, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(255, 60, 40, ${pulse.toFixed(3)})`;
    ctx.lineWidth = 3 * gaugeScale;
    ctx.stroke();
  }

  // Draw pressure value in center, to three significant figures
  // Scale font size with gauge, no minimum so it scales to zero at extreme distances
  const valueFontSize = 12 * gaugeScale;
  ctx.font = `bold ${valueFontSize}px monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Draw text outline for crispness
  ctx.strokeStyle = 'rgba(20, 22, 28, 0.8)';
  ctx.lineWidth = 2 * gaugeScale;
  const pressureText = formatGaugeValue(pressureBar);
  ctx.strokeText(pressureText, 0, -1 * gaugeScale);
  ctx.fillStyle = '#fff';
  ctx.fillText(pressureText, 0, -1 * gaugeScale);

  // Draw "bar" unit below the value
  const unitFontSize = 7 * gaugeScale;
  ctx.font = `${unitFontSize}px monospace`;
  ctx.fillStyle = '#999';
  ctx.fillText('bar', 0, 7 * gaugeScale);

  ctx.restore();
}

// Only flow nodes at least this large get a thermometer (keeps pipes/valves uncluttered)
const THERMOMETER_MIN_VOLUME = 5; // m³

/**
 * Render a thermometer beside each large hydraulic node, next to its pressure
 * gauge. Fixed 0-400°C column so readings are visually comparable across the
 * plant; the numeric value is printed alongside.
 */
export function renderThermometers(
  ctx: CanvasRenderingContext2D,
  simState: SimulationState,
  plantState: PlantState,
  view: ViewState,
  getScreenBounds?: (component: PlantComponent) => { topCenter: Point; scale: number; width?: number } | null,
  nodeIds?: Iterable<string>
): void {
  if (!getScreenBounds) return;

  for (const nodeId of nodeIds ?? simState.flowNodes.keys()) {
    const node = simState.flowNodes.get(nodeId);
    if (!node) continue;
    const component = findComponentForFlowNode(nodeId, plantState);
    if (!component) continue;

    // Cross-vessels always get thermometers on both sections: the inner duct's
    // volume is small but its temperature is a headline reading (hot-leg /
    // cold-return split on gas-cooled plants)
    if (component.type !== 'crossVessel' &&
        (!node.volume || node.volume < THERMOMETER_MIN_VOLUME)) continue;

    // Use parent reactor vessel geometry for contained sub-nodes (same as gauges)
    const containedBy = (component as { containedBy?: string }).containedBy;
    const parentVessel = containedBy ? plantState.components.get(containedBy) : undefined;
    const boundsComponent = (parentVessel && parentVessel.type === 'reactorVessel') ? parentVessel : component;

    const screenBounds = getScreenBounds(boundsComponent);
    if (!screenBounds) continue;

    const scale = readoutScale(screenBounds.scale);
    const stemLengthPx = 25;
    const gaugeRadius = 20 * scale;

    let anchorX = screenBounds.topCenter.x;
    let topY = screenBounds.topCenter.y;

    // Mirror the pressure-gauge X offsets for reactor vessel sub-nodes
    if (parentVessel && parentVessel.type === 'reactorVessel') {
      const rv = parentVessel as ReactorVesselComponent;
      // Core region id: '-inside' suffix (legacy) or the vessel's coreBarrelId (new)
      const isInsideBarrel = component.id.includes('-inside') || component.id === rv.coreBarrelId;
      anchorX += rv.innerDiameter * view.zoom * scale * (isInsideBarrel ? -0.15 : 0.15);
      if (isInsideBarrel) topY += 10 * scale;
    }

    // Mirror the pressure-gauge X offsets for cross-vessel inner/annulus nodes
    if (component.type === 'crossVessel') {
      const cv = component as CrossVesselComponent;
      const isInnerDuct = nodeId.endsWith('-inner');
      anchorX += cv.length * view.zoom * scale * (isInnerDuct ? 0.15 : -0.15);
      if (isInnerDuct) topY += 10 * scale;
    }

    // Beside the gauge on a ring's side (see renderPressureGauge)
    if (drawnRingDiameter(component as never) !== undefined && screenBounds.width !== undefined) {
      anchorX = screenBounds.topCenter.x - screenBounds.width / 2 - gaugeRadius;
    }

    // Place the thermometer just left of the pressure gauge
    const centerX = anchorX - (gaugeRadius + 12 * scale);
    const centerY = topY - stemLengthPx * scale - gaugeRadius;

    const T_C = node.fluid.temperature - 273.15;
    const tubeH = 30 * scale;
    const tubeW = 5 * scale;
    const bulbR = 4.5 * scale;

    // Fill fraction on a fixed 0-400°C scale
    const frac = Math.min(1, Math.max(0, T_C / 400));

    ctx.save();
    ctx.translate(centerX, centerY);

    const tubeTop = -tubeH / 2;
    const tubeBottom = tubeH / 2;

    // Glass tube (rounded) + bulb outline
    ctx.beginPath();
    ctx.moveTo(-tubeW / 2, tubeBottom);
    ctx.lineTo(-tubeW / 2, tubeTop);
    ctx.arc(0, tubeTop, tubeW / 2, Math.PI, 0);
    ctx.lineTo(tubeW / 2, tubeBottom);
    ctx.fillStyle = 'rgba(230, 238, 245, 0.9)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, tubeBottom + bulbR * 0.6, bulbR, 0, Math.PI * 2);
    ctx.fillStyle = '#e03030';
    ctx.fill();

    // Mercury column
    const colH = frac * tubeH;
    ctx.fillStyle = '#e03030';
    ctx.fillRect(-tubeW / 4, tubeBottom - colH, tubeW / 2, colH + bulbR * 0.4);

    // Tick marks every 100°C
    ctx.strokeStyle = '#333';
    ctx.lineWidth = scale * 0.8;
    for (let i = 1; i <= 3; i++) {
      const y = tubeBottom - (i / 4) * tubeH;
      ctx.beginPath();
      ctx.moveTo(tubeW / 2, y);
      ctx.lineTo(tubeW / 2 + 2.5 * scale, y);
      ctx.stroke();
    }

    // Outline the tube and bulb
    ctx.beginPath();
    ctx.moveTo(-tubeW / 2, tubeBottom);
    ctx.lineTo(-tubeW / 2, tubeTop);
    ctx.arc(0, tubeTop, tubeW / 2, Math.PI, 0);
    ctx.lineTo(tubeW / 2, tubeBottom);
    ctx.strokeStyle = '#222';
    ctx.lineWidth = scale;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, tubeBottom + bulbR * 0.6, bulbR, 0, Math.PI * 2);
    ctx.stroke();

    // Numeric value to the left of the tube, with a heavy dark outline for
    // contrast. No size floor: readoutScale keeps it legible longer when
    // zooming out, then lets it taper away like everything else.
    const fontSize = 12 * scale;
    ctx.font = `bold ${fontSize}px monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const label = `${Math.round(T_C)}°C`;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
    ctx.lineWidth = 3 * scale;
    ctx.strokeText(label, -tubeW / 2 - 3 * scale, 0);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, -tubeW / 2 - 3 * scale, 0);

    ctx.restore();
  }
}


/**
 * Render a building/containment component.
 * Draws the back wall like a tank, but positioned at the back of the footprint in world space.
 * Also draws a wall outline on top of the red dashed footprint.
 */
/** Wall color for a building: steel/concrete blend by steelFraction */
function buildingWallColor(building: BuildingComponent): { r: number; g: number; b: number } {
  const steelFrac = building.steelFraction ?? 0.1;
  const steelColor = { r: 100, g: 105, b: 115 };
  const concreteColor = { r: 180, g: 175, b: 165 };
  return {
    r: Math.round(steelColor.r * steelFrac + concreteColor.r * (1 - steelFrac)),
    g: Math.round(steelColor.g * steelFrac + concreteColor.g * (1 - steelFrac)),
    b: Math.round(steelColor.b * steelFrac + concreteColor.b * (1 - steelFrac)),
  };
}

/**
 * Wall thickness (m) a building renders with: the wall its rating sizes
 * (wall-sizing.ts buildingWalls) - the same wall the simulation heats and
 * bursts. A building that cannot be sized (no steel) is drawn at its stored
 * thickness, with the reason in the console once.
 */
const buildingSizingComplaints = new Set<string>();
export function buildingWallThicknessM(building: BuildingComponent): number {
  try {
    return buildingWalls(buildingSpecOf(building), building.pressureRating ?? 0).wall;
  } catch (e) {
    if (!buildingSizingComplaints.has(building.id)) {
      buildingSizingComplaints.add(building.id);
      console.error(`[Render] ${(e as Error).message} Drawing its stored ${building.wallThickness} m wall.`);
    }
    return building.wallThickness;
  }
}

/** The rings round a steel shell, by the same sizing; none if it cannot be sized (buildingWallThicknessM says so). */
export function buildingRingsOf(building: BuildingComponent): BuildingRings | undefined {
  const spec = buildingSpecOf(building);
  if (!spec.ringSpacing || !(building.pressureRating! > 0)) return undefined;
  try {
    return buildingRings(spec, buildingWalls(spec, building.pressureRating!));
  } catch {
    return undefined;
  }
}

/**
 * The elevations (m) a building occupies.
 *
 * A building's `elevation` is its CAVITY FLOOR - the bottom of the clear
 * volume the simulation fills, and the frame its `floors` are given in
 * (simulation/building-rooms.ts). Every vertical figure here is measured from
 * it, so a cavity whose floor is up on a raised slab is DRAWN up there, with
 * the equipment standing in it. Drawing from grade instead put the room one
 * floor elevation out of place and left the vessel inside it sticking through
 * the roof.
 *
 * `bottom` is where the concrete reaches down to: grade for a raised cavity,
 * since something has to hold it up and that something is not a modelled node;
 * the cavity floor itself for one sunk below grade, whose basemat is buried.
 */
export function buildingExtent(
  building: Pick<BuildingComponent, 'elevation' | 'height'>
): { floor: number; roof: number; bottom: number } {
  const floor = building.elevation ?? 0;
  return { floor, roof: floor + building.height, bottom: Math.min(0, floor) };
}

/**
 * Project the circle of radius r around pos at the given elevation to a
 * screen-space ellipse. Uses the TRUE center and axis endpoints - never a
 * centroid of projected bounding-box corners, which drifts as the
 * (nonlinear) perspective projection changes with view angle.
 */
export function projectCircleToEllipse(
  worldToScreenFn: WorldToScreenFn,
  pos: Point,
  r: number,
  elev: number
): { cx: number; cy: number; rx: number; ry: number } {
  const e = worldToScreenFn({ x: pos.x + r, y: pos.y }, elev);
  const w = worldToScreenFn({ x: pos.x - r, y: pos.y }, elev);
  const back = worldToScreenFn({ x: pos.x, y: pos.y + r }, elev);
  const front = worldToScreenFn({ x: pos.x, y: pos.y - r }, elev);
  return {
    cx: (e.pos.x + w.pos.x) / 2,
    cy: (back.pos.y + front.pos.y) / 2,
    rx: Math.max(0, (e.pos.x - w.pos.x) / 2),
    ry: Math.max(0, (front.pos.y - back.pos.y) / 2),
  };
}

/** Horizontal gradient suggesting the curvature of a cylindrical wall */
function buildingShellGradient(
  ctx: CanvasRenderingContext2D,
  wallColor: { r: number; g: number; b: number },
  cx: number,
  rx: number
): CanvasGradient {
  const grad = ctx.createLinearGradient(cx - rx, 0, cx + rx, 0);
  const dark = `rgba(${Math.round(wallColor.r * 0.7)}, ${Math.round(wallColor.g * 0.7)}, ${Math.round(wallColor.b * 0.7)}, 0.65)`;
  const light = `rgba(${Math.min(255, wallColor.r + 25)}, ${Math.min(255, wallColor.g + 25)}, ${Math.min(255, wallColor.b + 25)}, 0.65)`;
  grad.addColorStop(0, dark);
  grad.addColorStop(0.35, light);
  grad.addColorStop(0.65, light);
  grad.addColorStop(1, dark);
  return grad;
}

/**
 * Floor of a cylindrical building (the filled base ellipse). Drawn in an
 * early ground pass so shadows, construction footprint outlines, and
 * contained components all render on top of it; renderBuilding then draws
 * only the wall band above it.
 */
export function renderBuildingFloor(
  ctx: CanvasRenderingContext2D,
  building: BuildingComponent,
  worldToScreenFn: WorldToScreenFn
): void {
  if (building.shape !== 'cylinder') return;

  const r = (building.diameter || 40) / 2;
  // The floor is the bottom of the CAVITY, not the ground line: what you look
  // down onto is the slab the equipment stands on
  const base = projectCircleToEllipse(worldToScreenFn, building.position, r, buildingExtent(building).floor);
  if (base.rx <= 0 || base.ry <= 0) return;

  ctx.save();
  const dpr = window.devicePixelRatio || 1;
  ctx.resetTransform();
  ctx.scale(dpr, dpr);

  ctx.beginPath();
  ctx.ellipse(base.cx, base.cy, base.rx, base.ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = buildingShellGradient(ctx, buildingWallColor(building), base.cx, base.rx);
  ctx.fill();

  ctx.restore();
}

/**
 * The near (camera-side) run of a building's footprint wall, drawn as a
 * final pass on top of everything inside it.
 *
 * The wall band renderBuilding draws is the FAR half of the shell, so
 * equipment inside a building always paints over the building - which reads
 * as "the equipment is standing in front of the building", especially for
 * anything below grade whose buried half hangs under the floor ellipse.
 * Restoring the near edge on top puts the equipment back inside the wall.
 */
export function renderBuildingFrontEdge(
  ctx: CanvasRenderingContext2D,
  building: BuildingComponent,
  worldToScreenFn: WorldToScreenFn
): void {
  const wall = buildingWallColor(building);
  const thicknessM = buildingWallThicknessM(building);
  const pos = building.position;
  const { bottom } = buildingExtent(building);

  ctx.save();
  const dpr = window.devicePixelRatio || 1;
  ctx.resetTransform();
  ctx.scale(dpr, dpr);
  ctx.strokeStyle = `rgb(${wall.r}, ${wall.g}, ${wall.b})`;
  ctx.lineCap = 'butt';

  if (building.shape === 'cylinder') {
    const r = (building.diameter || 40) / 2;
    const base = projectCircleToEllipse(worldToScreenFn, pos, r, bottom);
    if (base.rx > 0 && base.ry > 0) {
      // px per metre from the projection itself, so the drawn wall keeps its
      // real thickness at any zoom or camera distance
      ctx.lineWidth = Math.max(2, thicknessM * (base.rx / r));
      ctx.beginPath();
      // 0..PI clockwise sweeps through +y, the half of the base ellipse
      // nearest the camera
      ctx.ellipse(base.cx, base.cy, base.rx, base.ry, 0, 0, Math.PI, false);
      ctx.stroke();
    }
  } else {
    // The near run sits OUTSIDE the cavity, like the rest of the shell in
    // renderBuilding: its centreline is half a wall out from the cavity face,
    // so a stroke of the wall's thickness fills cavity face to outer face.
    const halfW = (building.width || 40) / 2 + thicknessM / 2;
    const halfD = (building.length || 40) / 2 + thicknessM / 2;
    const frontLeft = worldToScreenFn({ x: pos.x - halfW, y: pos.y - halfD }, bottom);
    const frontRight = worldToScreenFn({ x: pos.x + halfW, y: pos.y - halfD }, bottom);
    if (frontLeft.scale > 0 && frontRight.scale > 0) {
      const pxPerM = Math.abs(frontRight.pos.x - frontLeft.pos.x) / (halfW * 2);
      ctx.lineWidth = Math.max(2, thicknessM * pxPerM);
      ctx.beginPath();
      ctx.moveTo(frontLeft.pos.x, frontLeft.pos.y);
      ctx.lineTo(frontRight.pos.x, frontRight.pos.y);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * The interior of a building, as its rooms rather than as one volume.
 *
 * A divided building's rooms are separate volumes at separate pressures,
 * temperatures and LEVELS - a flooded sump under a dry cavity is the ordinary
 * case, and one fill across the envelope draws it as neither. So each room is
 * filled over its own elevation span from its own fluid, and the solid slabs
 * between them are drawn as the concrete they are.
 *
 * Called with the interior already clipped to the shell, and with a mapping
 * from an absolute elevation to a screen y, so the caller keeps ownership of
 * the projection - the cylinder and the rectangle arrive at y differently and
 * neither should be re-derived here.
 *
 * Falls back to the single fill when a building has no rooms, which keeps
 * every undivided building drawing exactly as it did.
 */
export function renderBuildingInterior(
  ctx: CanvasRenderingContext2D,
  building: BuildingComponent,
  isSimulating: boolean,
  x: number,
  w: number,
  yOf: (elevation: number) => number
): void {
  const rooms = buildingRooms({
    elevation: building.elevation ?? 0,
    height: building.height,
    floors: building.floors,
    floorThickness: building.floorThickness,
    label: building.id,
  });
  const fluids = building.roomFluids;

  // A room is filled from its own fluid where the rooms have fluids, and from
  // the building's own where they do not yet - construction mode, or a count
  // that disagrees, where drawing each room against someone else's state would
  // be worse than drawing them all alike. Either way it is filled ROOM BY ROOM,
  // never as one rect over the envelope: the slab bands are concrete, and
  // running the fill through them puts fluid where the structure is.
  const perRoom = fluids && fluids.length === rooms.length;

  rooms.forEach((room, i) => {
    const yTop = yOf(room.top);
    const yBottom = yOf(room.bottom);
    const h = yBottom - yTop;
    if (h <= 0) return;
    const fluid = perRoom ? fluids[i] : building.fluid;
    if (fluid) {
      const layers = getPhaseLayers(building, fluid, isSimulating);
      ctx.globalAlpha = 0.65;
      renderFluidWithNcg(ctx, fluid, x, yTop, w, h,
        layers, 6);
      ctx.globalAlpha = 1.0;
    } else {
      ctx.fillStyle = 'rgba(26, 26, 26, 0.65)';
      ctx.fillRect(x, yTop, w, h);
    }
  });
}

/**
 * The floor slabs between a divided building's rooms, drawn as the structure
 * they are - the same concrete as the walls, on the same terms.
 *
 * Separate from the interior fill, and not conditioned on anything the
 * simulation knows, because a slab is part of the building: it is there in
 * construction mode, before any room has a fluid, exactly as the exterior
 * walls are. It is drawn in the wall's own colour, opaque, over the
 * translucent back wall, with the same highlight along its edges that the
 * wall faces get - the edges are what make it read as a floor plate. Shading
 * it dark instead made it legible by making it look like a void rather than
 * concrete.
 */
export function renderBuildingSlabs(
  ctx: CanvasRenderingContext2D,
  building: BuildingComponent,
  x: number,
  w: number,
  yOf: (elevation: number) => number,
  wallColor: { r: number; g: number; b: number },
  broken: readonly BrokenSlab[] = []
): void {
  const rooms = buildingRooms({
    elevation: building.elevation ?? 0,
    height: building.height,
    floors: building.floors,
    floorThickness: building.floorThickness,
    label: building.id,
  });
  if (rooms.length === 1) return;

  // The exterior wall's own colour and alpha, with nothing done to it. A slab
  // is the same concrete as the walls, so it is drawn on the same terms; the
  // shading this used to carry only existed to beat the back wall that was
  // painted behind it, and that fill is gone.
  ctx.fillStyle = `rgba(${wallColor.r}, ${wallColor.g}, ${wallColor.b}, 0.65)`;
  ctx.strokeStyle = `rgb(${Math.min(255, wallColor.r + 30)}, ` +
    `${Math.min(255, wallColor.g + 30)}, ${Math.min(255, wallColor.b + 30)})`;
  ctx.lineWidth = 1;
  for (const room of rooms) {
    if (!room.slabAbove || room.slabAbove.thickness <= 0) continue;
    const ySlabTop = yOf(room.top + room.slabAbove.thickness);
    const ySlabBottom = yOf(room.top);
    if (ySlabBottom <= ySlabTop) continue;
    // One that has given way is what is left of it, with a hole in the middle
    const torn = broken.find(s => s.index === room.index);
    if (torn) {
      ctx.save();
      drawTornSlab(ctx, torn, m => x + w * (m / torn.half.x + 1) / 2, yOf, wallColor);
      ctx.restore();
      continue;
    }
    ctx.fillRect(x, ySlabTop, w, ySlabBottom - ySlabTop);
    ctx.strokeRect(x, ySlabTop, w, ySlabBottom - ySlabTop);
  }
}

function renderBuilding(
  ctx: CanvasRenderingContext2D,
  building: BuildingComponent,
  view: ViewState,
  isSimulating: boolean = false,
  worldToScreenFn?: WorldToScreenFn,
  isSelected: boolean = false,
  broken: readonly BrokenSlab[] = []
): void {
  // Get dimensions
  const faceWidth = building.shape === 'cylinder' ? (building.diameter || 40) : (building.width || 40);
  const depth = building.shape === 'cylinder' ? (building.diameter || 40) : (building.length || 40);
  const height = building.height;

  // Wall colors - blend steel and concrete based on steelFraction
  const steelFrac = building.steelFraction ?? 0.1;
  const steelColor = { r: 100, g: 105, b: 115 };
  const concreteColor = { r: 180, g: 175, b: 165 };
  const wallColor = {
    r: Math.round(steelColor.r * steelFrac + concreteColor.r * (1 - steelFrac)),
    g: Math.round(steelColor.g * steelFrac + concreteColor.g * (1 - steelFrac)),
    b: Math.round(steelColor.b * steelFrac + concreteColor.b * (1 - steelFrac)),
  };
  const wallColorStr = `rgb(${wallColor.r}, ${wallColor.g}, ${wallColor.b})`;
  const wallHighlightStr = `rgb(${Math.min(255, wallColor.r + 30)}, ${Math.min(255, wallColor.g + 30)}, ${Math.min(255, wallColor.b + 30)})`;

  const wallM = buildingWallThicknessM(building);
  const wallPx = Math.max(2, wallM * view.zoom);

  // Where the cavity sits: its floor is the building's own elevation, not the
  // ground line (buildingExtent)
  const { floor, roof, bottom } = buildingExtent(building);

  // In isometric mode with perspective, use worldToScreenFn to properly position
  // the back wall in world-Y space (farther away = higher on screen, smaller)
  if (worldToScreenFn) {
    ctx.save();

    // Reset the context transform to draw in absolute screen coordinates
    // The canvas renderer has already translated to the component position
    // We must re-apply the device pixel ratio scale after reset
    const dpr = window.devicePixelRatio || 1;
    ctx.resetTransform();
    ctx.scale(dpr, dpr);

    const halfW = faceWidth / 2;
    const halfD = depth / 2;
    const pos = building.position;

    if (building.shape === 'cylinder') {
      // Cylindrical shell. All geometry is derived by projecting the TRUE
      // center and axis endpoints of the circle - never a centroid of
      // projected bounding-box corners, which drifts as the (nonlinear)
      // perspective projection changes with view angle.
      const r = halfW;
      const base = projectCircleToEllipse(worldToScreenFn, pos, r, bottom);
      const cavityBase = projectCircleToEllipse(worldToScreenFn, pos, r, floor);
      const top = projectCircleToEllipse(worldToScreenFn, pos, r, roof);

      // Wall band of the shell: up the left side, over the top rim, down
      // the right side, closed along the BACK arc of the base ellipse. The
      // base ellipse interior (the floor) is excluded - it is drawn by
      // renderBuildingFloor in an early ground pass so shadows, footprint
      // outlines, and contained components appear on top of it.
      const shellPath = () => {
        ctx.beginPath();
        ctx.moveTo(base.cx - base.rx, base.cy);
        ctx.lineTo(top.cx - top.rx, top.cy);
        ctx.ellipse(top.cx, top.cy, top.rx, top.ry, 0, Math.PI, 2 * Math.PI, false);
        ctx.lineTo(base.cx + base.rx, base.cy);
        ctx.ellipse(base.cx, base.cy, base.rx, base.ry, 0, 0, Math.PI, true);
        ctx.closePath();
      };

      // Backdrop fill: horizontal gradient suggests wall curvature
      shellPath();
      ctx.fillStyle = buildingShellGradient(ctx, wallColor, base.cx, base.rx);
      ctx.fill();

      // Interior (fluid or dark void), clipped to the wall band
      const baseScale = worldToScreenFn({ x: pos.x, y: pos.y }, 0).scale;
      const wallPxScaled = wallPx * baseScale;
      ctx.save();
      shellPath();
      ctx.clip();
      const innerX = cavityBase.cx - cavityBase.rx + wallPxScaled;
      const innerW = 2 * (cavityBase.rx - wallPxScaled);
      // Room by room. An elevation's y is the TOP of its own projected
      // ellipse, which is what puts a room's ceiling where the shell's rim
      // would be at that height; the roof uses the already-projected `top`
      // and the cavity floor `cavityBase`, so the ends match the shell
      // exactly rather than being re-derived and drifting by a pixel.
      const cylinderYOf = (elev: number) => elev >= roof ? top.cy - top.ry
        : elev <= floor ? cavityBase.cy
          : projectCircleToEllipse(worldToScreenFn, pos, r, elev).cy;
      renderBuildingInterior(ctx, building, isSimulating, innerX, innerW, cylinderYOf);
      // Still inside the shell clip, so a slab cannot spill past the curve
      renderBuildingSlabs(ctx, building, innerX, innerW, cylinderYOf, wallColor, broken);
      ctx.restore();

      // Shell outline and roof rim
      ctx.strokeStyle = wallHighlightStr;
      ctx.lineWidth = 1;
      shellPath();
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(top.cx, top.cy, top.rx, top.ry, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Footprint wall outline (matches the projected base circle exactly)
      ctx.strokeStyle = wallColorStr;
      ctx.lineWidth = Math.max(2, wallPx * baseScale);
      ctx.beginPath();
      ctx.ellipse(base.cx, base.cy, base.rx, base.ry, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Selection highlight traces the wall band (the clickable region),
      // not the footprint - the floor ellipse is deliberately excluded.
      if (isSelected) {
        ctx.strokeStyle = COLORS.selectionHighlight;
        ctx.lineWidth = 3;
        shellPath();
        ctx.stroke();
      }
    } else {
      // width/length/height are the CLEAR cavity - the free volume the
      // simulation fills (factory.ts sizes the building node from w*l*h). The
      // concrete sits OUTSIDE that, so the envelope drawn here is the cavity
      // grown by the wall on each side and over the roof, reaching down to
      // `bottom` - grade, or the buried basemat of a cavity sunk below it.
      // Where two cavities abut, their bands overlap on screen rather than
      // each carving a half wall out of its own room - one thickness per
      // building is the model, and the overlap is what that costs at a shared
      // wall.
      const t = wallM;
      const outW = halfW + t;
      const outD = halfD + t;

      // Project corners at the envelope's bottom for the footprint
      const frontLeft = worldToScreenFn({ x: pos.x - outW, y: pos.y - outD }, bottom);
      const backLeft = worldToScreenFn({ x: pos.x - outW, y: pos.y + outD }, bottom);
      const backRight = worldToScreenFn({ x: pos.x + outW, y: pos.y + outD }, bottom);

      // Back wall extends from there to the top of the roof
      const backLeftTop = worldToScreenFn({ x: pos.x - outW, y: pos.y + outD }, roof + t);

      // Back wall dimensions in screen space
      const backWallWidth = backRight.pos.x - backLeft.pos.x;
      const backWallHeight = backLeft.pos.y - backLeftTop.pos.y;  // Screen Y is inverted

      // Inner area: the cavity's own width, but projected on the plane the
      // back wall above is drawn on - the ENVELOPE's back face, not the
      // cavity's. Those are two different depths, a wall thickness apart, and
      // in an isometric projection depth moves screen Y, so taking the width
      // from one plane and the elevations from the other made the fill sit a
      // little above or below the wall it fills, drifting as the camera turned.
      // One plane for both, and they stay locked together at any angle.
      const cavityLeft = worldToScreenFn({ x: pos.x - halfW, y: pos.y + outD }, floor);
      const cavityRight = worldToScreenFn({ x: pos.x + halfW, y: pos.y + outD }, floor);
      const innerX = cavityLeft.pos.x;
      const innerW = cavityRight.pos.x - cavityLeft.pos.x;
      const faceYOf = (elev: number) =>
        worldToScreenFn({ x: pos.x - halfW, y: pos.y + outD }, elev).pos.y;

      // The walls, as a FRAME: the envelope with the cavity punched out of it,
      // filled in one even-odd path. What is drawn is the concrete - the side
      // walls either side of the rooms, the roof slab over them, and the
      // basemat below - and nothing is painted behind the cavity, where the
      // room fills go. Filling the whole envelope instead, which is what this
      // did, put a second layer of wall colour behind every room: a floor slab
      // drawn in the wall's own colour then vanished into it, and had to be
      // darkened to be seen, which made concrete read as a void. With the
      // backdrop gone the slabs are drawn in exactly this colour, unmodified,
      // because they are exactly this concrete seen edge-on.
      ctx.fillStyle = `rgba(${wallColor.r}, ${wallColor.g}, ${wallColor.b}, 0.65)`;
      ctx.beginPath();
      ctx.rect(backLeft.pos.x, backLeftTop.pos.y, backWallWidth, backWallHeight);
      ctx.rect(innerX, faceYOf(roof), innerW, faceYOf(floor) - faceYOf(roof));
      ctx.fill('evenodd');

      // Room by room, from that same plane, so a room on screen is the room
      // the simulation fills
      renderBuildingInterior(ctx, building, isSimulating, innerX, innerW, faceYOf);
      // The slabs between them are structure, so they are drawn whether or not
      // the simulation is running and whether or not the rooms have fluids
      renderBuildingSlabs(ctx, building, innerX, innerW, faceYOf, wallColor, broken);

      // Highlight edges on back wall
      ctx.strokeStyle = wallHighlightStr;
      ctx.lineWidth = 1;
      ctx.strokeRect(backLeft.pos.x, backLeftTop.pos.y, backWallWidth, backWallHeight);

      // Footprint wall, traced along the MID-wall line so that a stroke of the
      // wall's own thickness lands between the cavity and the envelope above.
      const midW = halfW + t / 2;
      const midD = halfD + t / 2;
      const mid = (sx: number, sy: number) =>
        worldToScreenFn({ x: pos.x + sx * midW, y: pos.y + sy * midD }, bottom).pos;
      ctx.strokeStyle = wallColorStr;
      ctx.lineWidth = Math.max(2, wallPx * frontLeft.scale);
      ctx.beginPath();
      ctx.moveTo(mid(-1, -1).x, mid(-1, -1).y);
      ctx.lineTo(mid(1, -1).x, mid(1, -1).y);
      ctx.lineTo(mid(1, 1).x, mid(1, 1).y);
      ctx.lineTo(mid(-1, 1).x, mid(-1, 1).y);
      ctx.closePath();
      ctx.stroke();
    }

    ctx.restore();
  } else {
    // Non-isometric (2D) fallback - just draw like a tank. The cavity is the
    // stored size and the concrete goes outside it, as in the 2.5D path above.
    const innerW = faceWidth * view.zoom;
    const innerH = height * view.zoom;
    const w = innerW + wallPx * 2;
    const h = innerH + wallPx * 2;

    ctx.fillStyle = wallColorStr;
    ctx.fillRect(-w / 2, -h / 2, w, h);

    if (building.fluid) {
      const layers = getPhaseLayers(building, building.fluid, isSimulating);
      renderFluidWithNcg(ctx, building.fluid, -innerW / 2, -innerH / 2, innerW, innerH, layers, 6);
    } else {
      ctx.fillStyle = '#1a1a1a';
      ctx.fillRect(-innerW / 2, -innerH / 2, innerW, innerH);
    }

    ctx.strokeStyle = wallHighlightStr;
    ctx.lineWidth = 1;
    ctx.strokeRect(-w / 2, -h / 2, w, h);
  }
}

/**
 * Render a cross-vessel component.
 * Cross-vessels are structural extensions of a parent vessel (like RPV) that allow
 * a hot pipe to pass through to an external component (like a steam generator).
 * The outer shell is continuous with the parent vessel; the inner pipe carries hot fluid.
 */
function renderCrossVessel(
  ctx: CanvasRenderingContext2D,
  cv: CrossVesselComponent,
  view: ViewState,
  _isSimulating: boolean = false,
  _worldToScreenFn?: WorldToScreenFn
): void {
  // Cross-vessel renders the same way as heat exchanger - using local coordinates
  // with the canvas transform handling isometric projection and positioning.
  // This ensures bounding box, selection, and ports all line up correctly.
  const length = cv.length;
  const outerDiam = cv.outerDiameter;
  const innerDiam = cv.innerDiameter;
  const wallThickness = cv.wallThickness;
  const innerWallThickness = cv.innerWallThickness;

  // Steel colors for the vessel wall
  const steelColor = { r: 100, g: 105, b: 115 };
  const steelColorStr = `rgb(${steelColor.r}, ${steelColor.g}, ${steelColor.b})`;
  const steelHighlightStr = `rgb(${Math.min(255, steelColor.r + 30)}, ${Math.min(255, steelColor.g + 30)}, ${Math.min(255, steelColor.b + 30)})`;

  // Draw in local coordinates (centered at origin) - let canvas transform handle positioning
  const lengthPx = length * view.zoom;
  const outerDiamPx = outerDiam * view.zoom;
  const innerDiamPx = innerDiam * view.zoom;
  const wallPx = Math.max(2, wallThickness * view.zoom);
  const innerWallPx = Math.max(1, innerWallThickness * view.zoom);

  // Outer shell (the pressure boundary), at its own metal temperature
  const endHalo = beginHeatHalo(ctx, cv.outerShellTemperature);
  ctx.fillStyle = hotColor(steelColorStr, cv.outerShellTemperature);
  ctx.fillRect(-lengthPx / 2, -outerDiamPx / 2, lengthPx, outerDiamPx);
  endHalo();

  // Annulus (cold fluid)
  const annulusFluid = (cv as any).annulusFluid;
  if (annulusFluid) {
    ctx.fillStyle = getFluidColor(annulusFluid);
  } else {
    ctx.fillStyle = getFluidColor({ temperature: 565, pressure: 15.5e6, phase: 'liquid', quality: 0, flowRate: 0 });
  }
  ctx.fillRect(-lengthPx / 2 + wallPx, -outerDiamPx / 2 + wallPx,
    lengthPx - wallPx * 2, outerDiamPx - wallPx * 2);

  // Inner pipe wall (the liner), at its own metal temperature. No halo: it
  // is inside the shell, and its light is already in its colour.
  const innerOuterDiamPx = innerDiamPx + innerWallPx * 2;
  ctx.fillStyle = hotColor(steelColorStr, cv.wallTemperature);
  ctx.fillRect(-lengthPx / 2 + wallPx, -innerOuterDiamPx / 2,
    lengthPx - wallPx * 2, innerOuterDiamPx);

  // Hot-duct insulation lining the inner pipe (if any): the gas runs in the
  // bore it leaves
  const insulPx = Math.min((cv.innerInsulationThickness ?? 0) * view.zoom, innerDiamPx / 2);
  if (insulPx > 0) {
    ctx.fillStyle = '#cfc6ae'; // ceramic fibre
    ctx.fillRect(-lengthPx / 2 + wallPx + innerWallPx, -innerDiamPx / 2,
      lengthPx - wallPx * 2 - innerWallPx * 2, innerDiamPx);
  }
  const boreDiamPx = innerDiamPx - 2 * insulPx;

  // Inner hot fluid
  if (cv.fluid) {
    ctx.fillStyle = getFluidColor(cv.fluid);
  } else {
    ctx.fillStyle = getFluidColor({ temperature: 593, pressure: 15.5e6, phase: 'liquid', quality: 0, flowRate: 0 });
  }
  ctx.fillRect(-lengthPx / 2 + wallPx + innerWallPx, -boreDiamPx / 2,
    lengthPx - wallPx * 2 - innerWallPx * 2, boreDiamPx);

  // Outline
  ctx.strokeStyle = steelHighlightStr;
  ctx.lineWidth = 1;
  ctx.strokeRect(-lengthPx / 2, -outerDiamPx / 2, lengthPx, outerDiamPx);
}

// ============================================================================
// Burst Overlay Rendering
// ============================================================================

/**
 * Render burst overlays (the warning border and the break-size label) for
 * all burst components.
 *
 * `anchorFor` is where the break actually IS on the component, resolved once
 * per frame by break-fx.ts and shared with the crack, the spray and the
 * break's flow arrow - so the label hangs under the crack rather than on the
 * component's centreline. Without it the label falls back to the component
 * centre.
 */
export function renderBurstOverlays(
  ctx: CanvasRenderingContext2D,
  simState: SimulationState,
  plantState: PlantState,
  view: ViewState,
  getScreenBounds?: (component: PlantComponent) => { topCenter: Point; scale: number; width?: number; height?: number } | null,
  anchorFor?: (nodeId: string) => BreakAnchor | null
): void {
  // Skip if no burst states
  if (!simState.burstStates || simState.burstStates.size === 0) {
    return;
  }

  for (const burstState of simState.burstStates.values()) {
    const nodeId = burstState.nodeId;
    // Only render for burst components
    if (!burstState.isBurst) continue;

    // Find the component that corresponds to this burst node
    let component: PlantComponent | undefined;
    for (const [compId, comp] of plantState.components) {
      const simNodeId = (comp as { simNodeId?: string }).simNodeId;
      if (simNodeId === nodeId || compId === nodeId) {
        component = comp;
        break;
      }
      // For heat exchangers: node ID is "{componentId}-tube" (or "-tube-b2" for a
      // second bundle) or "{componentId}-shell"
      // For cross-vessels: "{componentId}-inner" or "{componentId}-annulus"
      if (nodeId.startsWith(compId + '-') &&
          (isHxTubeNodeId(nodeId) || nodeId.endsWith('-shell') ||
           nodeId.endsWith('-inner') || nodeId.endsWith('-annulus'))) {
        component = comp;
        break;
      }
    }

    if (!component) continue;

    // Get screen position
    let screenPos: Point;
    let scale = 1;
    let width = 50;
    let height = 50;

    if (getScreenBounds) {
      const bounds = getScreenBounds(component);
      if (!bounds) continue;
      screenPos = bounds.topCenter;
      scale = bounds.scale;
      if (bounds.width === undefined || bounds.height === undefined) {
        console.error(`[renderBurstOverlays] getScreenBounds returned no width/height for ${component.id}`);
      }
      width = bounds.width ?? 50;
      height = bounds.height ?? 50;
    } else {
      // No getScreenBounds callback - this shouldn't happen in normal operation
      console.error(`[renderBurstOverlays] No getScreenBounds callback provided for ${component.id}`);
      const compBounds = getComponentBounds(component, view);
      screenPos = worldToScreen(component.position, view);
      width = compBounds.width;
      height = compBounds.height;
    }

    // Draw dashed red warning border around the component. The border follows
    // the component's real screen bounds; stroke/dash/symbol sizes use the
    // shared readout law so the warning stays visible longer when zoomed out.
    const rScale = readoutScale(scale);
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 0, 0, 0.8)';
    ctx.lineWidth = 3 * rScale;
    ctx.setLineDash([8 * rScale, 4 * rScale]);

    // screenPos is topCenter (top of component), so the component extends from
    // screenPos.y (top) to screenPos.y + height (bottom)
    const borderPadding = 5 * rScale;
    ctx.strokeRect(
      screenPos.x - width / 2 - borderPadding,
      screenPos.y - borderPadding,  // Start at top
      width + borderPadding * 2,
      height + borderPadding * 2
    );
    ctx.restore();

    // The label hangs under the crack break-fx drew - the same anchor as the
    // spray and the arrow, so there is no second opinion about where the
    // hole is.
    const anchor = anchorFor?.(nodeId) ?? null;
    let labelX = anchor ? (anchor.crack.x0 + anchor.crack.x1) / 2 : screenPos.x;
    const labelY = anchor ? Math.max(anchor.crack.y0, anchor.crack.y1) + 4 * rScale : screenPos.y + height / 2;
    if (!anchor && burstState.breakLocation !== undefined && component.type === 'pipe') {
      // No resolved anchor (no break connection yet): a pipe at least knows
      // where along its length it went.
      labelX = screenPos.x + (burstState.breakLocation - 0.5) * width;
    }

    // Draw break percentage label
    ctx.save();
    ctx.fillStyle = '#ff3333';
    ctx.font = `bold ${12 * rScale}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    // A hairline that passes 140 kg/s is still worth naming: a tear of
    // 0.02% of a 9 m pool rounded to "0% break", which reads as no break.
    const pct = burstState.currentBreakFraction * 100;
    const breakPct = pct >= 1 ? pct.toFixed(0) : pct.toPrecision(1);
    ctx.fillText(`${breakPct}% break`, labelX, labelY);
    ctx.restore();
  }
}

/**
 * Arrow endpoints for an opening between a component and its own container
 * that is drawn at a single point (the two nozzles land on the same spot - a
 * steam generator's shell outlet into the vessel around it). The arrow sits
 * on that point and points OUT of the inner component when the connection
 * runs inner -> container, INTO it the other way. Without this the pair had
 * no length, so the arrow pointed east whatever the flow did, and the grid
 * dropped the run altogether and drew the arrow at the two nozzles' outside
 * positions instead - outside the vessel it is inside.
 *
 * A nozzle at the inner component's exact centre has no outward direction;
 * the arrow then points up the screen.
 */
export function openingArrowEndpoints(
  point: Point,
  innerCenter: Point,
  fromIsInner: boolean,
  half: number,
  scale: number
): ConnectionScreenEndpoints {
  let ux = point.x - innerCenter.x;
  let uy = point.y - innerCenter.y;
  const d = Math.hypot(ux, uy);
  if (d > 1e-9) { ux /= d; uy /= d; } else { ux = 0; uy = -1; }
  if (!fromIsInner) { ux = -ux; uy = -uy; }
  return {
    fromPos: { x: point.x - ux * half, y: point.y - uy * half },
    toPos: { x: point.x + ux * half, y: point.y + uy * half },
    scale,
  };
}
