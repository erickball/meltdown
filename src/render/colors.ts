import { Fluid, PlantState } from '../types';
import {
  saturationPressure,
  saturationTemperature,
  saturatedLiquidDensity,
  saturatedVaporDensity,
  saturatedLiquidEnergy,
  saturatedVaporEnergy,
  vaporCv
} from '../simulation/water-properties';
import {
  GasComposition,
  GasSpecies,
  GAS_PROPERTIES,
  ALL_GAS_SPECIES,
  totalMoles,
  R_GAS,
} from '../simulation/gas-properties';
import { incandescentColor } from './incandescence';
import { coolantById } from '../simulation/coolant';
import { portCoolant } from '../simulation/plant-coolants';

/**
 * The NCG partial pressure (Pa) a display fluid's stamped moles represent,
 * or 0 when it carries no gas. P = nRT/V, over the volume the producer of
 * those moles used: the vapour space when the simulation stamped them
 * (Fluid.gasVolume), the whole volume for a construction-mode display fill.
 */
export function ncgGasVolume(fluid: Fluid): number {
  const v = fluid.gasVolume ?? fluid.volume;
  return v && v > 0 ? v : 0;
}

export function ncgPartialPressure(fluid: Fluid): number {
  const V = ncgGasVolume(fluid);
  if (!fluid.ncg || V <= 0) return 0;
  const moles = totalMoles(fluid.ncg);
  if (moles <= 0) return 0;
  return moles * R_GAS * fluid.temperature / V;
}

/**
 * The pressure the steam tables are to be evaluated at for a display fluid.
 *
 * `Fluid.steamPressure` says so outright and is the only thing trusted here:
 * `Fluid.pressure` is a TOTAL when the per-frame sync wrote it and a STEAM
 * PARTIAL when the construction write-back or the gas-fill display helper
 * did (that is the initial-condition convention the factory reads), and with
 * NCG moles on the side nothing distinguishes the two. Subtracting the NCG
 * partial from a pressure that never included it is what took a tank holding
 * 17 mbar of steam under a bar of air to -0.98 bar, out of the steam tables
 * and into a throw that stopped the canvas for the session.
 *
 * A fluid nobody has labelled is taken at its own pressure - which is right
 * for the fluids that carry no gas at all, and those are the only ones the
 * label is optional for.
 */
export function steamPressureOf(fluid: Fluid): number {
  if (fluid.steamPressure !== undefined) return fluid.steamPressure;
  return fluid.pressure;
}

/** Total pressure (Pa) of a display fluid: steam partial + NCG partial. */
export function totalPressureOf(fluid: Fluid): number {
  return steamPressureOf(fluid) + ncgPartialPressure(fluid);
}

// Temperature color mapping for fluids
// Water: dark blue (cold 0°C) -> light blue (saturation)
// Steam: white (saturated) -> yellow (100°C superheat) -> orange (500°C superheat)

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

export function lerpRGB(c1: RGB, c2: RGB, t: number): RGB {
  return {
    r: lerp(c1.r, c2.r, t),
    g: lerp(c1.g, c2.g, t),
    b: lerp(c1.b, c2.b, t),
  };
}

export function rgbToString(c: RGB, alpha: number = 1): string {
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${alpha})`;
}

// ============================================================================
// Internal-energy-based fluid color scale
// ============================================================================
// All water/steam colors derive from specific internal energy (kJ/kg):
// deep blue for cold liquid, fading to a pale blue at the critical-point energy
// (~2030 kJ/kg) and to white a little above it, staying close to white past the
// maximum saturated-vapor energy (~2604 kJ/kg), then into yellow/orange for
// strongly superheated steam.
// Two-phase nodes get a natural visual split (liquid at u_f, vapor at u_g)
// that fades as pressure approaches critical, where u_f and u_g converge.

// Critical point temperature (374°C in Kelvin)
const T_CRITICAL = 647.3;
// Steam table validity range for color lookups (triple point to just below critical)
const T_TABLE_MIN = 274;
const T_TABLE_MAX = 647.0;

interface EnergyStop {
  u: number; // kJ/kg
  color: RGB;
}

const ENERGY_COLOR_STOPS: EnergyStop[] = [
  { u: 0,    color: { r: 15, g: 40, b: 100 } },   // near-freezing liquid - deep blue
  { u: 420,  color: { r: 30, g: 80, b: 160 } },   // ~100°C liquid - dark blue
  { u: 850,  color: { r: 50, g: 120, b: 200 } },  // ~200°C liquid - medium blue
  { u: 1640, color: { r: 120, g: 180, b: 240 } }, // ~344°C liquid (PWR) - light blue
  { u: 2200, color: { r: 255, g: 255, b: 255 } }, // a little past critical (2030, a pale blue) - white
  { u: 2604, color: { r: 255, g: 254, b: 238 } }, // max saturated vapor - barely off white
  { u: 3250, color: { r: 255, g: 240, b: 130 } }, // superheated steam - yellow
  { u: 3700, color: { r: 255, g: 140, b: 50 } },  // strongly superheated - orange
];

/**
 * Map specific internal energy (J/kg) to a fluid color.
 * Piecewise-linear through ENERGY_COLOR_STOPS; saturates at the scale ends.
 */
export function getEnergyColor(u_Jkg: number): RGB {
  const u = u_Jkg / 1000; // kJ/kg
  const stops = ENERGY_COLOR_STOPS;
  if (u <= stops[0].u) return stops[0].color;
  for (let i = 1; i < stops.length; i++) {
    if (u <= stops[i].u) {
      const t = (u - stops[i - 1].u) / (stops[i].u - stops[i - 1].u);
      return lerpRGB(stops[i - 1].color, stops[i].color, t);
    }
  }
  return stops[stops.length - 1].color;
}

/** Clamp a temperature into the steam-table range for color lookups only. */
function clampTableT(T: number): number {
  return Math.max(T_TABLE_MIN, Math.min(T_TABLE_MAX, T));
}

/**
 * Saturated liquid color at a given saturation temperature: the color of
 * u_f(T_sat). Converges to the critical point's pale blue as T_sat approaches critical.
 */
function getSaturatedLiquidColor(T_sat: number): RGB {
  if (T_sat >= T_CRITICAL) return getEnergyColor(2030e3);
  return getEnergyColor(saturatedLiquidEnergy(clampTableT(T_sat)));
}

/**
 * Saturated vapor color at a given saturation temperature: the color of
 * u_g(T_sat). Nearly white at typical pressures, converging to pale blue near critical.
 */
function getSaturatedVaporColor(T_sat: number): RGB {
  if (T_sat >= T_CRITICAL) return getEnergyColor(2030e3);
  return getEnergyColor(saturatedVaporEnergy(clampTableT(T_sat)));
}

// Saturation temperature as function of pressure
// Uses the actual steam table for consistency with physics calculations
export function getSaturationTemp(pressure: number): number {
  return saturationTemperature(pressure);
}

/**
 * Get saturated liquid specific volume (m³/kg) at given pressure
 * Uses the actual steam table for consistency with physics calculations
 */
function getSaturatedLiquidVolume(pressure: number): number {
  const T_sat = saturationTemperature(pressure);
  const rho_f = saturatedLiquidDensity(T_sat);
  return 1 / rho_f;
}

/**
 * Get saturated vapor specific volume (m³/kg) at given pressure
 * Uses the actual steam table for consistency with physics calculations
 */
function getSaturatedVaporVolume(pressure: number): number {
  const T_sat = saturationTemperature(pressure);
  const rho_g = saturatedVaporDensity(T_sat);
  return 1 / rho_g;
}

/**
 * Convert mass quality (x) to volume fraction (α) for two-phase mixture
 * α = x·v_g / (x·v_g + (1-x)·v_f)
 *
 * Volume fraction represents the fraction of space occupied by vapor,
 * which is what we want for visual display (pixel fraction that is white/vapor)
 *
 * IMPORTANT: When NCG is present, we must use steam partial pressure (not total)
 * for saturation calculations. Pass fluid with ncg, temperature, and volume to enable this.
 */
export function massQualityToVolumeFraction(
  quality: number,
  pressure: number,
  fluid?: Fluid
): number {
  const x = Math.max(0, Math.min(1, quality));
  const plain = fluid && plainColors({ ...fluid, phase: 'two-phase', quality: x });
  if (plain) return plain.quality;

  // Saturation is set by the STEAM pressure, not the total: the fluid says
  // which its own pressure is (see steamPressureOf).
  const steamPressure = fluid ? steamPressureOf(fluid) : pressure;

  const v_f = getSaturatedLiquidVolume(steamPressure);
  const v_g = getSaturatedVaporVolume(steamPressure);

  // α = x·v_g / (x·v_g + (1-x)·v_f)
  const numerator = x * v_g;
  const denominator = x * v_g + (1 - x) * v_f;

  if (denominator <= 0) return x; // Fallback to mass quality
  return numerator / denominator;
}

// Debug flag for fluid color tracing
let debugFluidColor = false;
let debugFluidColorCount = 0;
export function setDebugFluidColor(enabled: boolean): void {
  debugFluidColor = enabled;
  debugFluidColorCount = 0;
}

/**
 * Saturation temperature to color a fluid from: the reference its steam's
 * energy is measured up from.
 *
 * Below the pressure at the cold end of the color table (T_TABLE_MIN, a kelvin
 * above the triple point) that reference is T_TABLE_MIN itself. Steam that
 * thin is an ideal gas, whose energy depends on temperature alone, so
 * u = u_g(T_ref) + cv (T - T_ref) holds at any lower pressure. The frost
 * point is not needed, and for a trace of steam (a core whose cladding has
 * consumed it all, a dry helium loop) it lies below anything the water model
 * covers and the lookup throws, taking the frame with it. A NEGATIVE pressure
 * still goes to the lookup and still throws: that is a bookkeeping error.
 */
function colorReferenceTemp(steamPressure: number): number {
  if (steamPressure >= 0 && steamPressure < saturationPressure(T_TABLE_MIN)) return T_TABLE_MIN;
  return getSaturationTemp(steamPressure);
}

/**
 * Salts and metals: what each looks like, from just melted to 800 C. Nitrate
 * melts straw-coloured and darkens as it is heated, FLiBe is nearly clear
 * (tinted here so as to be seen), lead is a bright grey, and
 * sodium and NaK are brighter.
 */
const PLAIN_LIQUID_COLORS: Record<string, [RGB, RGB]> = {
  nitrate: [{ r: 226, g: 200, b: 112 }, { r: 190, g: 110, b: 40 }],
  flibe: [{ r: 96, g: 176, b: 150 }, { r: 170, g: 232, b: 190 }],
  lead: [{ r: 104, g: 108, b: 122 }, { r: 190, g: 184, b: 186 }],
  'lead-bismuth': [{ r: 112, g: 98, b: 124 }, { r: 200, g: 178, b: 200 }],
  sodium: [{ r: 186, g: 188, b: 180 }, { r: 236, g: 206, b: 160 }],
  nak: [{ r: 160, g: 184, b: 200 }, { r: 214, g: 200, b: 190 }],
};

/** The colours of a salt or metal and of the gas over it, and the share of the
 *  space that gas fills. Null for water. */
function plainColors(fluid: Omit<Fluid, 'flowRate'>): { liquid: RGB; vapor: RGB; quality: number } | null {
  if (!fluid.coolant || fluid.coolant === 'water') return null;
  const c = coolantById(fluid.coolant), ramp = PLAIN_LIQUID_COLORS[c.id];
  if (!ramp) throw new Error(`[Colors] no colour for ${c.name}`);
  const T = Math.max(c.freezes, Math.min(c.criticalTemperature, fluid.temperature));
  const x = fluid.phase === 'liquid' ? 0 : fluid.phase === 'vapor' ? 1 : fluid.quality ?? 0;
  const gas = x / c.saturatedVaporDensity(T), liquid = (1 - x) / c.saturatedLiquidDensity(T);
  return {
    liquid: lerpRGB(ramp[0], ramp[1], (T - c.freezes) / (1073 - c.freezes)),
    vapor: fluid.ncg && totalMoles(fluid.ncg) > 0 ? getNcgColor(fluid.ncg, T) : getGasDisplayColor('Ar', T),
    quality: gas / (gas + liquid),
  };
}

/** The colour of a salt or metal alone, for a speckle of it; null for water. */
export function plainLiquidColor(fluid: Omit<Fluid, 'flowRate'>): RGB | null {
  return plainColors(fluid)?.liquid ?? null;
}

export function getFluidColor(fluid: Fluid): string {
  const plain = plainColors(fluid);
  if (plain) return rgbToString(lerpRGB(plain.liquid, plain.vapor, plain.quality), 1.0);
  const T = fluid.temperature;
  const T_sat = colorReferenceTemp(steamPressureOf(fluid));

  // Check for NCG-dominated vapor/gas mixtures
  // When NCG is present in vapor phase, blend steam color with NCG color
  // based on mole fraction
  const ncgMoles = fluid.ncg ? totalMoles(fluid.ncg) : 0;

  // Handle two-phase specially - we return a simple blend here,
  // but components use getTwoPhaseColors for pixelated rendering
  if (fluid.phase === 'two-phase') {
    const liquidColor = getSaturatedLiquidColor(T_sat);
    const vaporColor = getSaturatedVaporColor(T_sat);
    // Default to 50% quality if undefined
    const quality = fluid.quality ?? 0.5;
    // Each phase by the share of the SPACE it fills, as the speckled drawings
    // show it (getTwoPhaseColors): at condenser pressure, steam filling a
    // quarter of a pipe is a hundred-thousandth of the mass in it.
    const space = massQualityToVolumeFraction(quality, fluid.pressure, fluid);
    let gasColor = vaporColor;

    // If NCG is present it shares that space with the steam, by partial pressure.
    // This prevents abrupt color changes when steam transitions to two-phase
    if (ncgMoles > 0 && fluid.ncg && ncgGasVolume(fluid) > 0) {
      const P_ncg = ncgMoles * R_GAS * T / ncgGasVolume(fluid);
      // Dalton: the total is what the steam and the gas each contribute, so
      // the fraction cannot exceed 1 and needs no clamp to say so.
      const P_total = steamPressureOf(fluid) + P_ncg;
      const ncgFraction = P_total > 0 ? P_ncg / P_total : 0;

      if (debugFluidColor && debugFluidColorCount++ < 20) {
        console.log(`[getFluidColor] TWO-PHASE: T=${T?.toFixed(1)}K, P=${(P_total/1e5)?.toFixed(3)}bar, ncgMoles=${ncgMoles.toFixed(1)}, vol=${fluid.volume?.toFixed(1)}m³, P_ncg=${(P_ncg/1e5).toFixed(3)}bar, ncgFrac=${ncgFraction.toFixed(3)}, quality=${quality.toFixed(3)}`);
      }

      if (ncgFraction > 0.001) {
        const ncgColor = getNcgColor(fluid.ncg, T);
        gasColor = lerpRGB(vaporColor, ncgColor, ncgFraction);
        if (debugFluidColor && debugFluidColorCount < 25) {
          console.log(`  -> blending with ncgColor: r=${ncgColor.r}, g=${ncgColor.g}, b=${ncgColor.b}, gas space: r=${gasColor.r.toFixed(0)}, g=${gasColor.g.toFixed(0)}, b=${gasColor.b.toFixed(0)}`);
        }
      }
    } else if (debugFluidColor && ncgMoles > 0 && debugFluidColorCount++ < 20) {
      console.log(`[getFluidColor] TWO-PHASE (no blend): ncgMoles=${ncgMoles.toFixed(1)}, vol=${fluid.volume}, hasNcg=${!!fluid.ncg}`);
    }

    return rgbToString(lerpRGB(liquidColor, gasColor, space), 1.0);  // Use same opacity as vapor for consistency
  }

  // Handle vapor explicitly - always use steam colors regardless of temperature
  // This ensures vapor is never shown as blue even with impossible state values
  if (fluid.phase === 'vapor') {
    // Steam color from specific internal energy (see getTemperatureColor)
    const steamColor = getTemperatureColor(T, T_sat, 'vapor');

    // If NCG is present, blend with NCG color based on partial pressure fraction
    // Using pressure ratio instead of mole ratio because fluid.mass may not be set
    if (ncgMoles > 0 && fluid.ncg && ncgGasVolume(fluid) > 0) {
      // Calculate NCG partial pressure: P_ncg = n * R * T / V (the vapour space)
      const P_ncg = ncgMoles * R_GAS * T / ncgGasVolume(fluid);
      const P_total = steamPressureOf(fluid) + P_ncg;

      // NCG fraction by partial pressure (which equals mole fraction for ideal gases)
      const ncgFraction = P_total > 0 ? P_ncg / P_total : 0;

      if (debugFluidColor && debugFluidColorCount++ < 20) {
        console.log(`[getFluidColor] VAPOR: T=${T?.toFixed(1)}K, P=${(P_total/1e5)?.toFixed(3)}bar, ncgMoles=${ncgMoles.toFixed(1)}, vol=${fluid.volume?.toFixed(1)}m³, P_ncg=${(P_ncg/1e5).toFixed(3)}bar, ncgFrac=${ncgFraction.toFixed(3)}`);
      }

      if (ncgFraction > 0.001) {  // Only blend if NCG is significant (> 0.1%)
        // Get NCG color by blending component colors
        const ncgColor = getNcgColor(fluid.ncg, T);

        // Blend steam and NCG colors
        const blended = lerpRGB(steamColor, ncgColor, ncgFraction);
        if (debugFluidColor && debugFluidColorCount < 25) {
          console.log(`  -> blending with ncgColor: r=${ncgColor.r}, g=${ncgColor.g}, b=${ncgColor.b}, result: r=${blended.r.toFixed(0)}, g=${blended.g.toFixed(0)}, b=${blended.b.toFixed(0)}`);
        }
        return rgbToString(blended, 1.0);
      }
    } else if (debugFluidColor && ncgMoles > 0 && debugFluidColorCount++ < 20) {
      console.log(`[getFluidColor] VAPOR (no blend): ncgMoles=${ncgMoles.toFixed(1)}, vol=${fluid.volume}, hasNcg=${!!fluid.ncg}`);
    }

    return rgbToString(steamColor, 1.0);
  }

  // Liquid - use temperature-based color
  const color = getTemperatureColor(T, T_sat, 'liquid');
  return rgbToString(color, 1.0);
}

/**
 * Temperature-shaded gas display colors. Species listed here shift shade
 * with gas temperature; everything else keeps its tabulated GAS_PROPERTIES
 * color. Helium runs from a darker purple when cold to a bright violet when
 * hot, spanning the gas-cooled-reactor operating range (the ramp saturates
 * at its endpoints - the ~260 C cold leg sits near the dark end, the ~750 C
 * hot leg near the bright end).
 */
const GAS_TEMP_RAMPS: Partial<Record<GasSpecies, { cold: RGB; hot: RGB; T_cold: number; T_hot: number }>> = {
  He: {
    cold: { r: 150, g: 96, b: 165 },   // darker purple
    hot: { r: 208, g: 130, b: 255 },   // bright violet
    T_cold: 450,   // K
    T_hot: 1050,   // K
  },
};

/**
 * Display color for a single gas species, shaded by temperature where a
 * ramp is defined. Without a temperature (legends, static swatches) the
 * tabulated base color is returned.
 */
export function getGasDisplayColor(species: GasSpecies, temperature?: number): RGB {
  const ramp = GAS_TEMP_RAMPS[species];
  if (ramp && temperature !== undefined) {
    // lerp() clamps t to [0, 1], so the ramp saturates outside its range
    const t = (temperature - ramp.T_cold) / (ramp.T_hot - ramp.T_cold);
    return lerpRGB(ramp.cold, ramp.hot, t);
  }
  return hexToRGBColor(GAS_PROPERTIES[species].color);
}

/**
 * Get the color for an NCG mixture based on composition.
 */
function getNcgColor(ncg: GasComposition, temperature?: number): RGB {
  const total = totalMoles(ncg);
  if (total <= 0) return { r: 128, g: 128, b: 128 };  // Default gray

  let r = 0, g = 0, b = 0;

  for (const species of ALL_GAS_SPECIES) {
    const fraction = ncg[species] / total;
    if (fraction <= 0) continue;

    const color = getGasDisplayColor(species, temperature);
    r += color.r * fraction;
    g += color.g * fraction;
    b += color.b * fraction;
  }

  return { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
}

// Get liquid and vapor colors at saturation for two-phase rendering
// Returns volumeFraction (not mass quality) for proper visual representation
export function getTwoPhaseColors(fluid: Fluid): { liquid: RGB; vapor: RGB; quality: number } {
  const plain = plainColors(fluid);
  if (plain) return plain;
  const massQuality = fluid.quality ?? 0.5;
  // Convert mass quality to volume fraction for visual display
  // Volume fraction represents what fraction of SPACE is occupied by vapor
  // which is what we want for pixel-based rendering
  // Pass fluid for NCG-aware pressure correction
  const volumeFraction = massQualityToVolumeFraction(massQuality, fluid.pressure, fluid);
  // Get temperature-dependent saturation colors (converge near critical point)
  const T_sat = getSaturationTemp(steamPressureOf(fluid));
  return {
    liquid: getSaturatedLiquidColor(T_sat),
    vapor: getSaturatedVaporColor(T_sat),
    quality: volumeFraction,  // Note: this is actually volume fraction now
  };
}

function getTemperatureColor(T: number, T_sat: number, phase: 'liquid' | 'vapor' | 'two-phase'): RGB {
  if (phase === 'liquid') {
    // Subcooled/saturated liquid: color from u_f(T). Compressed-liquid internal
    // energy is very close to saturated-liquid energy at the same temperature,
    // so this puts every liquid on the single energy color scale.
    const T_eff = Math.min(T, Math.max(T_sat, T_TABLE_MIN));
    return getEnergyColor(saturatedLiquidEnergy(clampTableT(T_eff)));
  } else if (phase === 'two-phase') {
    // Two-phase should be handled in getFluidColor with quality parameter
    // If we get here, that's a bug in the calling code
    throw new Error(`[Colors] getTemperatureColor called for two-phase without quality. ` +
      `Use getFluidColor instead. T=${T.toFixed(1)}K, T_sat=${T_sat.toFixed(1)}K`);
  } else {
    // Vapor/steam: u ≈ u_g(T_sat) + cv·(T − T_sat). Nearly white for typical
    // saturated steam, yellow then orange when strongly superheated.
    const u_sat = saturatedVaporEnergy(clampTableT(Math.min(T_sat, T)));
    const superheat = Math.max(0, T - T_sat);
    return getEnergyColor(u_sat + vaporCv(T) * superheat);
  }
}

// Component colors (structural elements)
export const COLORS = {
  // Structural
  steel: '#667788',
  steelDark: '#445566',
  steelHighlight: '#8899aa',
  concrete: '#555555',
  // Graphite: dark grey, and deliberately not steel-tinted, so the reflector
  // reads as a different material from the barrel that surrounds it.
  graphite: '#3a3a3c',
  graphiteDark: '#2a2a2c',

  // Accents
  warning: '#ffaa00',
  danger: '#ff4444',
  safe: '#44ff88',

  // UI
  gridLine: 'rgba(100, 100, 150, 0.2)',
  gridLineMajor: 'rgba(100, 100, 150, 0.4)',
  selectionHighlight: 'rgba(100, 150, 255, 0.5)',
  portAvailable: '#44ff88',
  portConnected: '#888888',
  // Port direction colors
  portInlet: '#44ff88',      // Green for inlet
  portOutlet: '#ff5544',     // Red for outlet
  portBidirectional: '#4488ff', // Blue for bidirectional
};

// Get color for component based on temperature stress
export function getComponentStressColor(temperature: number, maxSafeTemp: number): string {
  const ratio = temperature / maxSafeTemp;
  if (ratio < 0.7) return COLORS.steel;
  if (ratio < 0.9) return lerpColor(COLORS.steel, COLORS.warning, (ratio - 0.7) / 0.2);
  if (ratio < 1.0) return lerpColor(COLORS.warning, COLORS.danger, (ratio - 0.9) / 0.1);
  return COLORS.danger;
}

function lerpColor(hex1: string, hex2: string, t: number): string {
  const c1 = hexToRGB(hex1);
  const c2 = hexToRGB(hex2);
  return rgbToString(lerpRGB(c1, c2, t));
}

function hexToRGB(hex: string): RGB {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16),
  } : { r: 0, g: 0, b: 0 };
}

// Fuel rod colour: dark UO2 / oxide, glowing at its blackbody colour
// (see incandescence.ts). Temperature in Kelvin.
const FUEL_COLD: RGB = { r: 20, g: 20, b: 20 };

export function getFuelColor(temperature: number): string {
  return rgbToString(incandescentColor(FUEL_COLD, temperature));
}

/** Fuel-rod cladding (zirconium alloy) and a graphite fuel pebble, cold. */
const CLADDING_COLD: RGB = { r: 150, g: 152, b: 150 };
const PEBBLE_COLD: RGB = { r: 58, g: 58, b: 62 };

/**
 * Fuel drawn as the rods or pebbles themselves (the 3D view): what shows is
 * the cladding or the graphite, glowing with the fuel's temperature.
 */
export function getFuelSurfaceColor(temperature: number, form: 'rods' | 'pebbles'): string {
  return rgbToString(incandescentColor(form === 'pebbles' ? PEBBLE_COLD : CLADDING_COLD, temperature));
}

// ============================================================================
// NCG (Non-Condensible Gas) Visualization
// ============================================================================

/**
 * Check if a gas composition is approximately PURE air (N₂ + O₂ in ~4:1 ratio)
 * with no significant other gases. If true, use solid blended rendering.
 *
 * Returns true only when:
 * - N₂ and O₂ are in approximately air ratio (78:21)
 * - Other gases (H₂, He, etc.) are < 1% of total (very strict - any meaningful
 *   amount of other gas should trigger pixelated display)
 */
export function isApproximatelyPureAir(comp: GasComposition): boolean {
  const total = totalMoles(comp);
  if (total <= 0) return false;

  const n2Frac = comp.N2 / total;
  const o2Frac = comp.O2 / total;
  const otherFrac = 1 - n2Frac - o2Frac;

  // Air is ~78% N₂, ~21% O₂ (ratio 3.71:1)
  // Air-like ratio range is 3.5-4:1, which corresponds to:
  //   N₂: 77.8-80%, O₂: 20-22.2%
  // Use slightly tighter range to avoid false positives
  // Only use solid rendering when other gases are < 1%
  return n2Frac >= 0.77 && n2Frac <= 0.80 &&
         o2Frac >= 0.19 && o2Frac <= 0.23 &&
         otherFrac < 0.01;
}

// Keep old name as alias for backwards compatibility
export const isApproximatelyAir = isApproximatelyPureAir;

/**
 * Get the color for air - blends N₂ and O₂ colors.
 * Air is ~78% N₂ (gray-blue) + ~21% O₂ (green): a pale grey-green.
 */
export function getAirColor(): RGB {
  // Blend at ~78% N₂, ~22% O₂
  const n2 = hexToRGBColor(GAS_PROPERTIES.N2.color);
  const o2 = hexToRGBColor(GAS_PROPERTIES.O2.color);
  return {
    r: n2.r * 0.78 + o2.r * 0.22,
    g: n2.g * 0.78 + o2.g * 0.22,
    b: n2.b * 0.78 + o2.b * 0.22,
  };
}

/**
 * Parse a hex color string to RGB.
 */
export function hexToRGBColor(hex: string): RGB {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16),
  } : { r: 128, g: 128, b: 128 };
}

/**
 * Get an array of gas species present in the composition with their colors and fractions.
 * Used for pixelated NCG rendering.
 * Returns species sorted by mole fraction (highest first).
 *
 * Special handling for N₂ and O₂:
 * - If they're in air-like ratio (~78:21), combine them into pseudo-species "Air"
 * - Any excess N₂ or O₂ beyond the air ratio is shown separately
 * - Other gases (H₂, He, etc.) always shown with their own colors
 */
export interface GasColorInfo {
  species: GasSpecies | 'Air';  // Allow pseudo-species "Air"
  color: RGB;
  fraction: number;  // mole fraction
}

export function getGasColorInfo(comp: GasComposition, temperature?: number): GasColorInfo[] {
  const total = totalMoles(comp);
  if (total <= 0) return [];

  const result: GasColorInfo[] = [];
  const n2 = comp.N2;
  const o2 = comp.O2;

  // Always try to extract maximum "air" from any N₂+O₂ mixture
  // Air is 78% N₂, 21% O₂, so the limiting component determines how much "air" we have
  // For every 0.78 mol N₂, we need 0.21 mol O₂ (ratio 3.71:1)
  if (n2 > 0 && o2 > 0) {
    const airRatioN2 = 0.78;
    const airRatioO2 = 0.21;

    // How much air can we make from available N₂ and O₂?
    const airFromN2 = n2 / airRatioN2;  // mol of "air" if N₂ is limiting
    const airFromO2 = o2 / airRatioO2;  // mol of "air" if O₂ is limiting
    const airMoles = Math.min(airFromN2, airFromO2);

    // N₂ and O₂ used for air
    const n2UsedForAir = airMoles * airRatioN2;
    const o2UsedForAir = airMoles * airRatioO2;

    // Excess N₂ or O₂
    const excessN2 = n2 - n2UsedForAir;
    const excessO2 = o2 - o2UsedForAir;

    // Add "Air" as a pseudo-species if significant
    const airFraction = (n2UsedForAir + o2UsedForAir) / total;
    if (airFraction > 0.01) {
      result.push({
        species: 'Air',
        color: getAirColor(),
        fraction: airFraction,
      });
    }

    // Add excess N₂ if significant
    if (excessN2 > total * 0.01) {
      result.push({
        species: 'N2',
        color: hexToRGBColor(GAS_PROPERTIES.N2.color),
        fraction: excessN2 / total,
      });
    }

    // Add excess O₂ if significant
    if (excessO2 > total * 0.01) {
      result.push({
        species: 'O2',
        color: hexToRGBColor(GAS_PROPERTIES.O2.color),
        fraction: excessO2 / total,
      });
    }
  } else {
    // Only N₂ or only O₂ (no air possible) - show them separately
    if (n2 > 0) {
      result.push({
        species: 'N2',
        color: hexToRGBColor(GAS_PROPERTIES.N2.color),
        fraction: n2 / total,
      });
    }
    if (o2 > 0) {
      result.push({
        species: 'O2',
        color: hexToRGBColor(GAS_PROPERTIES.O2.color),
        fraction: o2 / total,
      });
    }
  }

  // Add all other gas species (not N₂ or O₂)
  for (const species of ALL_GAS_SPECIES) {
    if (species === 'N2' || species === 'O2') continue;

    const moles = comp[species];
    if (moles > 0) {
      result.push({
        species,
        color: getGasDisplayColor(species, temperature),
        fraction: moles / total,
      });
    }
  }

  // Sort by fraction descending
  result.sort((a, b) => b.fraction - a.fraction);

  return result;
}

/**
 * Get the blended color for a gas mixture (used for air or simple display).
 * Returns mole-fraction weighted average of component colors.
 */
export function getBlendedGasColor(comp: GasComposition, temperature?: number): RGB {
  const total = totalMoles(comp);
  if (total <= 0) return { r: 128, g: 128, b: 128 };

  let r = 0, g = 0, b = 0;

  for (const species of ALL_GAS_SPECIES) {
    const fraction = comp[species] / total;
    if (fraction <= 0) continue;

    const color = getGasDisplayColor(species, temperature);
    r += color.r * fraction;
    g += color.g * fraction;
    b += color.b * fraction;
  }

  return { r, g, b };
}

/**
 * Get NCG visualization data for a fluid.
 * Returns null if no NCG present.
 *
 * isAir = true means pure air (N₂+O₂ in ~78:21, <3% other gases) -> solid rendering
 * isAir = false means use pixelated rendering with gasColors
 *
 * gasColors handles air-like mixtures intelligently:
 * - If N₂+O₂ are in air ratio, they appear as "Air" pseudo-species
 * - Any excess N₂ or O₂ beyond the ratio appears separately
 * - Other gases (H₂, He, etc.) always appear with their own colors
 */
export interface NcgVisualization {
  isAir: boolean;            // True = pure air, use solid blended rendering
  blendedColor: RGB;         // For pure air or fallback solid rendering
  gasColors: GasColorInfo[]; // For pixelated rendering (includes "Air" pseudo-species)
  totalMoles: number;
}

export function getNcgVisualization(ncg: GasComposition | undefined, temperature?: number): NcgVisualization | null {
  if (!ncg) return null;

  const total = totalMoles(ncg);
  if (total <= 0) return null;

  const isAir = isApproximatelyPureAir(ncg);

  return {
    isAir,
    blendedColor: isAir ? getAirColor() : getBlendedGasColor(ncg, temperature),
    gasColors: getGasColorInfo(ncg, temperature),
    totalMoles: total,
  };
}

// ============================================================================
// Color Legend Rendering
// ============================================================================

/**
 * Water color stops for legend gradient (cold liquid up to critical energy)
 */
const WATER_GRADIENT_STOPS: RGB[] = [
  ...ENERGY_COLOR_STOPS.filter(s => s.u < 2030).map(s => s.color), getEnergyColor(2030e3)];

/**
 * Steam color stops for legend gradient (critical energy through superheated)
 */
const STEAM_GRADIENT_STOPS: RGB[] = [
  getEnergyColor(2030e3), ...ENERGY_COLOR_STOPS.filter(s => s.u > 2030).map(s => s.color)];

/**
 * Legend item definition
 */
interface LegendItem {
  label: string;
  color?: string;        // For solid colors
  gradient?: RGB[];      // For gradient colors
}

/**
 * Render a color/gas legend at the bottom of the canvas.
 * Shows water gradient, steam gradient, air, and all NCG species.
 */
export function renderColorLegend(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  plant: PlantState
): void {
  const legendHeight = 24;
  const itemHeight = 14;
  const itemSpacing = 8;
  const gradientWidth = 50;
  const solidWidth = 14;
  const padding = 10;
  const fontSize = 10;

  // Build legend items
  const items: LegendItem[] = [
    { label: 'Water', gradient: WATER_GRADIENT_STOPS },
    { label: 'Steam', gradient: STEAM_GRADIENT_STOPS },
    { label: 'Air', color: rgbToString(getAirColor()) },
  ];
  // Salts and metals, where the plant has any
  const held = new Set<string>();
  for (const c of plant.components.values()) {
    for (const port of c.type === 'heatExchanger' ? ['tube', 'shell'] : ['']) {
      const id = portCoolant(c, port);
      if (id) held.add(id);
    }
  }
  items.splice(1, 0, ...[...held].map(id => {
    const name = coolantById(id).name;
    return { label: name[0].toUpperCase() + name.slice(1), gradient: PLAIN_LIQUID_COLORS[id] };
  }));

  // Add all gas species; temperature-ramped species (helium) get a
  // cold->hot gradient swatch so the legend matches what's on screen
  for (const species of ALL_GAS_SPECIES) {
    if (species === 'H2O') continue;   // the legend has steam already
    const props = GAS_PROPERTIES[species];
    const ramp = GAS_TEMP_RAMPS[species];
    items.push(ramp
      ? { label: props.formula, gradient: [ramp.cold, ramp.hot] }
      : { label: props.formula, color: props.color });
  }

  // Calculate total width needed
  let totalWidth = padding;
  for (const item of items) {
    const colorWidth = item.gradient ? gradientWidth : solidWidth;
    ctx.font = `${fontSize}px sans-serif`;
    const labelWidth = ctx.measureText(item.label).width;
    totalWidth += colorWidth + 4 + labelWidth + itemSpacing;
  }
  totalWidth -= itemSpacing; // Remove last spacing
  totalWidth += padding;

  // Position legend at bottom center, above the status bar (~35px tall)
  const statusBarHeight = 40; // Account for status bar at bottom of viewport
  const legendX = (canvasWidth - totalWidth) / 2;
  const legendY = canvasHeight - legendHeight - statusBarHeight;

  // Draw background
  ctx.fillStyle = 'rgba(20, 30, 40, 0.85)';
  ctx.fillRect(legendX, legendY, totalWidth, legendHeight);
  ctx.strokeStyle = 'rgba(100, 120, 140, 0.5)';
  ctx.lineWidth = 1;
  ctx.strokeRect(legendX, legendY, totalWidth, legendHeight);

  // Draw items
  let x = legendX + padding;
  const y = legendY + (legendHeight - itemHeight) / 2;

  ctx.font = `${fontSize}px sans-serif`;
  ctx.textBaseline = 'middle';

  for (const item of items) {
    const colorWidth = item.gradient ? gradientWidth : solidWidth;

    if (item.gradient) {
      // Draw gradient
      const gradient = ctx.createLinearGradient(x, 0, x + gradientWidth, 0);
      const stops = item.gradient;
      for (let i = 0; i < stops.length; i++) {
        gradient.addColorStop(i / (stops.length - 1), rgbToString(stops[i]));
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(x, y, gradientWidth, itemHeight);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
      ctx.lineWidth = 0.5;
      ctx.strokeRect(x, y, gradientWidth, itemHeight);
    } else if (item.color) {
      // Draw solid color
      ctx.fillStyle = item.color;
      ctx.fillRect(x, y, solidWidth, itemHeight);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
      ctx.lineWidth = 0.5;
      ctx.strokeRect(x, y, solidWidth, itemHeight);
    }

    // Draw label
    ctx.fillStyle = '#ccc';
    ctx.fillText(item.label, x + colorWidth + 4, y + itemHeight / 2);

    const labelWidth = ctx.measureText(item.label).width;
    x += colorWidth + 4 + labelWidth + itemSpacing;
  }
}

/** Baskets with this much of their ice (0-1) left in them: frosted white, down to bare wire. */
export function iceBasketColor(left: number): RGB {
  const ice = { r: 214, g: 234, b: 245 }, wire = { r: 78, g: 84, b: 92 };
  const mix = (k: 'r' | 'g' | 'b'): number => Math.round(wire[k] + (ice[k] - wire[k]) * left);
  return { r: mix('r'), g: mix('g'), b: mix('b') };
}
