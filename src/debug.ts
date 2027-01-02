/**
 * Debug utilities for monitoring simulation state
 */

import { bankPosition, positionOnCurve } from './simulation/operators/region-neutronics';
import { describeTripCondition, tripReading, tripStatus, type TripLogicConfig } from './simulation/trip-logic';
import { describeScenarioAction } from './simulation/scenario-describe';
import { connectionFlowArea } from './construction/unstated-connection';
import { traceDemand } from './simulation/trace-heating';
import { leakArea } from './simulation/building-leakage';
import { aerosolMass, countMedianDiameter, PARTICLES_PER_MOL } from './simulation/aerosol';
import { exchangeLegs } from './simulation/operators/exchange-flow';
import { pressureAtConnection } from './simulation/operators/connection-hydraulics';
import { drivesOf, fansOf, filterDrop } from './simulation/building-exhaust';
import { steelOxidizedFraction } from './simulation/operators/steel-oxidation';
import {
  SimulationState,
  SolverMetrics,
  calculateWaterState,
  distanceToSaturationLine,
  saturationPressure,
  getWaterPropsProfile,
  resetWaterPropsProfile,
  getSolverProfile,
  resetSolverProfile,
  getTurbineCondenserState,
  getConvectionHeatRates,
  getReactorPowerState,
} from './simulation';
import {
  GasComposition,
  totalMoles,
  ALL_GAS_SPECIES,
  FP_CLASSES,
  fpClassMoles,
  GAS_PROPERTIES,
  R_GAS,
  mixtureEnergy,
} from './simulation/gas-properties';
import { fpTotal } from './simulation/fission-products';
import { pumpDischargeFlow, pumpDischargePaths, pumpDrives, pumpHeadPressure, pumpHeadFraction, pumpShutoffFraction } from './simulation/operators/pump-curve';
import { compressorDuty } from './simulation/operators/compressor';
import { describeControllerSignal, primaryControllerSignal } from './simulation/operators/control-system';
import type { ControllerSignal } from './simulation/types';
import { hxBundleCount, hxTubeNodeIds } from './simulation/hx-bundles';
import { valveBodyNodeId } from './simulation/collapse-valves';
import { nodeAtNozzle } from './simulation/operators/nozzle-fluid';
import { meltFraction } from './simulation/operators/rate-operators';
import { coreBedFill } from './simulation/operators/pebble-spill';
import { coreFuelState } from './simulation/core-grid';
import { exposedParticleFraction } from './simulation/operators/graphite-oxidation';
import { basematErodedDepth } from './simulation/operators/mcci';
import { coreShape } from './simulation/operators/rod-collapse';
import { trisoFailedFraction } from './simulation/triso';
import type { FlowNode } from './simulation/types';
import { coolantById, coolantOf, WATER } from './simulation/coolant';
import { M_H2O_KG_PER_MOL } from './simulation/gas-properties';
import { spillState } from './simulation/operators/spill-bed';
import { pressureAtEnd } from './simulation/operators/connection-hydraulics';
import { terrainHeightAt } from './simulation/terrain';
import {
  formatMetres, stockedLines, stockLineDisplayName, pipeSpecDisplayName,
} from './game/stock';
import { iceBedReading, iceLevelNodeId } from './simulation/operators/ice-bed';
import { recombinerReading } from './simulation/operators/recombiner';
import { RECOMBINER_SIZES } from './recombiner-geometry';
import { poolReadout, poolStateLabel } from './render/pool-readout';
import { designPressureAbsBar } from './render/components';
import { pumpMotorElevation } from './types';
import { nodeLiquidLevelFraction } from './simulation';
import { poolCoverFallen } from './simulation/pool-structure';
import { nodeGasVolume } from './simulation/mixture-properties';
import { fuelMelting } from './simulation/solid-properties';
import type { PlantComponent, PlantStock, PoolComponent, RecombinerComponent } from './types';
import { electricalDetailHtml, powerSupplyRows, wireElectricalButtons } from './electrical-panel';
import type { ElectricalCommand } from './simulation/electrical';

// Store previous pressures to show transitions
let previousPressures: Map<string, number> = new Map();

/**
 * Format a number with appropriate precision and color coding
 */
function formatValue(value: number, unit: string = '', warnThreshold?: number, dangerThreshold?: number): string {
  let formatted: string;

  if (Math.abs(value) >= 1e6) {
    formatted = (value / 1e6).toFixed(2) + 'M';
  } else if (Math.abs(value) >= 1e3) {
    formatted = (value / 1e3).toFixed(2) + 'k';
  } else if (Math.abs(value) < 0.01 && value !== 0) {
    formatted = value.toExponential(2);
  } else {
    formatted = value.toFixed(2);
  }

  let cssClass = 'debug-value';
  if (dangerThreshold !== undefined && value > dangerThreshold) {
    cssClass = 'debug-danger';
  } else if (warnThreshold !== undefined && value > warnThreshold) {
    cssClass = 'debug-warning';
  }

  return `<span class="${cssClass}">${formatted}${unit}</span>`;
}

/**
 * Smart format for temperature (°C) - more digits for small/cold values
 */
function formatTemp(tempC: number): string {
  if (Math.abs(tempC) < 10) {
    return tempC.toFixed(2);  // e.g., "0.31" or "-5.25"
  } else if (Math.abs(tempC) < 100) {
    return tempC.toFixed(1);  // e.g., "70.5"
  } else {
    return tempC.toFixed(0);  // e.g., "260"
  }
}

/**
 * Smart format for pressure (bar) - more digits for low pressures
 */
function formatPressure(pBar: number): string {
  if (pBar < 0.1) {
    return pBar.toFixed(4);   // e.g., "0.0312"
  } else if (pBar < 1) {
    return pBar.toFixed(3);   // e.g., "0.312"
  } else if (pBar < 10) {
    return pBar.toFixed(2);   // e.g., "5.67"
  } else {
    return pBar.toFixed(1);   // e.g., "155.3"
  }
}

/**
 * Format NCG (Non-Condensible Gas) partial pressures for display.
 * Converts moles to partial pressure using ideal gas law: P = nRT/V
 * Returns HTML string for the NCG section, or empty string if no NCGs present.
 */
function formatNcgPressures(ncg: GasComposition, temperature: number, gasVolume: number): string {
  const total = totalMoles(ncg);
  if (total <= 0) return '';

  let html = '<div style="margin-top: 6px; padding-top: 6px; border-top: 1px solid #444;">';
  html += '<div style="color: #aaf; font-size: 10px; margin-bottom: 4px;">NCG Partial Pressures</div>';

  // Calculate total NCG pressure
  const P_total_ncg = (total * R_GAS * temperature) / gasVolume; // Pa - over the vapour space
  html += `<div class="detail-row"><span class="detail-label">Total NCG:</span><span class="detail-value" style="color: #faa;">${formatPressure(P_total_ncg / 1e5)} bar</span></div>`;

  // Show individual species
  for (const species of ALL_GAS_SPECIES) {
    const moles = ncg[species];
    if (moles > 0) {
      const P_species = (moles * R_GAS * temperature) / gasVolume; // Pa
      const P_bar = P_species / 1e5;
      const props = GAS_PROPERTIES[species];
      html += `<div class="detail-row"><span class="detail-label">${props.formula}:</span><span class="detail-value">${formatPressure(P_bar)} bar</span></div>`;
    }
  }

  html += '</div>';
  return html;
}

/**
 * Smart format for flow rate (kg/s) - more digits for low flows
 */
function formatFlow(flow: number): string {
  const absFlow = Math.abs(flow);
  if (absFlow < 1) {
    return flow.toFixed(2);   // e.g., "0.25" or "-0.03"
  } else if (absFlow < 10) {
    return flow.toFixed(1);   // e.g., "5.3"
  } else {
    return flow.toFixed(0);   // e.g., "1557"
  }
}

/**
 * Format density with one extra digit (always show .1 precision)
 */
function formatDensity(rho: number): string {
  if (rho < 10) {
    return rho.toFixed(2);    // e.g., "0.35"
  } else if (rho < 100) {
    return rho.toFixed(1);    // e.g., "72.5"
  } else {
    return rho.toFixed(1);    // e.g., "975.3" (extra digit vs previous)
  }
}

/** Pressure solver status for debug panel display */
export interface PressureSolverDebugInfo {
  enabled: boolean;
  status: {
    ran: boolean;
    iterations: number;
    converged: boolean;
    stagnated: boolean;
    maxImbalance: number;
    K_max: number | undefined;
  } | null;
}

/**
 * Update the debug panel with current simulation state
 */
export function updateDebugPanel(
  state: SimulationState,
  metrics: SolverMetrics,
  pressureSolverInfo?: PressureSolverDebugInfo
): void {
  // Solver info
  const solverDiv = document.getElementById('debug-solver');
  if (solverDiv) {
    const rtRatioClass = metrics.realTimeRatio < 0.5 ? 'debug-danger' :
                        metrics.realTimeRatio < 0.95 ? 'debug-warning' : 'debug-value';

    // Format dt limiter - shorten operator names
    let limiterDisplay = metrics.dtLimitedBy;
    if (limiterDisplay === 'config.maxDt') limiterDisplay = 'maxDt';
    if (limiterDisplay.startsWith('operator:')) limiterDisplay = limiterDisplay.slice('operator:'.length);

    // Build error contributors display - always reserve space for 3 lines to prevent layout jumping
    let errorContributorsHtml = '';
    const emptyLine = '<span style="color: #444; font-size: 10px; margin-left: 12px;">•</span>';
    // Only meaningful when the error controller is what actually set dt - under
    // any other ceiling the error norm is not what shortened the step, and
    // listing its contributors invites chasing the wrong term.
    // The controller weighs two estimates. When the flow solve's is the larger,
    // the RK45 contributors are not what set the step either.
    if (metrics.dtLimitedBy === 'error-controller' && metrics.flowSolveError) {
      const { nodeId, relative, of } = metrics.flowSolveError;
      const tip = of === 'power'
        ? 'The flow solve predicts how much coolant the core will hold when the step ends, and power follows the coolant ' +
          'at once. The core ended up holding something else, which put the power off by this much.'
        : of === 'controller'
        ? 'The step has to assume where each controller will move its valve, pump, heater or rods before it knows what the ' +
          'plant will do. This one ended up furthest from that, by this share of what it controls.'
        : 'The flow solve predicts how each pressure will change over the step. This component ended the step ' +
        'furthest from its prediction, so the flows in and out of it were off by this share of what it holds.';
      errorContributorsHtml = `<br><span class="debug-label" style="font-size: 10px;">Error sources:</span><br>` +
        `<span title="${tip}" style="color: #aaa; font-size: 10px; margin-left: 12px;">• ${nodeId} ` +
        `<span style="color: #7af;">${of === 'controller' ? 'controller' : 'flow solve'}</span>: off by ${(relative * 100).toPrecision(2)}%${of === 'power' ? '' : of === 'controller' ? ' of what it controls' : ' of its contents'}</span>` +
        `<br>${emptyLine}<br>${emptyLine}`;
    } else if (metrics.dtLimitedBy === 'error-controller' && metrics.topErrorContributors && metrics.topErrorContributors.length > 0) {
      const typeLabels: Record<string, string> = {
        'mass': 'mass',
        'energy': 'energy',
        'throughput': 'flow-thru',
        'momentum': 'momentum',
        'temperature': 'temp',
        'power': 'power',
        'precursor': 'precursor'
      };
      // Build lines for each contributor (up to 3)
      const lines: string[] = [];
      for (let i = 0; i < 3; i++) {
        if (i < metrics.topErrorContributors.length) {
          const c = metrics.topErrorContributors[i];
          const pct = (c.contribution * 100).toFixed(0);
          const typeLabel = typeLabels[c.type] || c.type;
          lines.push(`<span style="color: #aaa; font-size: 10px; margin-left: 12px;">• ${c.nodeId} <span style="color: #7af;">${typeLabel}</span> (${pct}%): ${c.description}</span>`);
        } else {
          lines.push(emptyLine);
        }
      }
      errorContributorsHtml = `<br><span class="debug-label" style="font-size: 10px;">Error sources:</span><br>${lines.join('<br>')}`;
    } else {
      // Always show the section with placeholder lines to prevent layout jumping
      errorContributorsHtml = `<br><span class="debug-label" style="font-size: 10px; color: #555;">Error sources:</span><br>${emptyLine}<br>${emptyLine}<br>${emptyLine}`;
    }

    // Build pressure solver status display
    let pressureSolverHtml = '';
    if (pressureSolverInfo) {
      if (!pressureSolverInfo.enabled) {
        pressureSolverHtml = `<br><span class="debug-label">Pressure solver:</span> <span style="color: #666;">disabled</span>`;
      } else if (pressureSolverInfo.status) {
        const s = pressureSolverInfo.status;
        // Format K_max
        const kMaxStr = s.K_max !== undefined
          ? `${(s.K_max / 1e6).toFixed(0)} MPa`
          : 'unlimited';
        // Format convergence status
        let statusStr: string;
        let statusClass: string;
        if (s.converged) {
          statusStr = `converged (${s.iterations} iter)`;
          statusClass = 'debug-value';
        } else if (s.stagnated) {
          statusStr = `stagnated (${s.iterations} iter)`;
          statusClass = 'debug-warning';
        } else {
          statusStr = `${s.iterations} iter`;
          statusClass = 'debug-warning';
        }
        pressureSolverHtml = `<br><span class="debug-label">Pressure solver:</span> <span class="${statusClass}">${statusStr}</span>, K<sub>max</sub>=${kMaxStr}`;
      }
    }

    // Format simulation time nicely
    const simTimeStr = state.time < 60 ? `${state.time.toFixed(2)}s` :
                       state.time < 3600 ? `${(state.time / 60).toFixed(2)}m` :
                       `${(state.time / 3600).toFixed(2)}h`;

    // Check if we're viewing a historical state (state time doesn't match latest metrics)
    // This happens when using history navigation - solver metrics aren't stored per-state
    const isHistorical = Math.abs(state.time - metrics.lastSimTime) > 0.01;
    const historyWarning = isHistorical
      ? `<br><span style="color: #fa0; font-size: 10px;">⚠ Viewing historical state - solver metrics are from latest step</span>`
      : '';

    solverDiv.innerHTML = `
      <span class="debug-label">Sim time:</span> <span class="debug-value">${simTimeStr}</span> <span style="color: #888;">(${metrics.totalSteps.toLocaleString()} steps)</span>${historyWarning}<br>
      <span class="debug-label">Target dt:</span> ${formatValue(metrics.currentDt * 1000, 'ms')}<br>
      <span class="debug-label">Actual dt:</span> ${formatValue(metrics.actualDt * 1000, 'ms')} <span style="color: #888;">(${limiterDisplay})</span><br>
      <span class="debug-label">Stability limit:</span> ${metrics.maxStableDt === Infinity ? 'none' : `${formatValue(metrics.maxStableDt * 1000, 'ms')} <span style="color: #888;">(${metrics.stabilityLimitedBy}, ×0.8→${formatValue(metrics.maxStableDt * 0.8 * 1000, 'ms')})</span>`}<br>
      <span class="debug-label">Wall time:</span> ${formatValue(metrics.lastStepWallTime, 'ms', 16, 33)}<br>
      <span class="debug-label">RT Ratio:</span> <span class="${rtRatioClass}">${metrics.realTimeRatio.toFixed(3)}x</span>${pressureSolverHtml}${errorContributorsHtml}
    `;
  }

  // Neutronics - only show if a core is linked
  const neutronicsDiv = document.getElementById('debug-neutronics');
  if (neutronicsDiv) {
    const n = state.neutronics;

    // Check if neutronics is active (has a linked core)
    if (!n.coreId) {
      neutronicsDiv.innerHTML = '<span style="color: #666; font-style: italic;">No reactor core in configuration</span>';
    } else {
      const powerPct = (n.power / n.nominalPower) * 100;
      const rhoDisplay = (n.reactivity * 1e5).toFixed(1); // Display in pcm
      const rb = n.reactivityBreakdown;

      // Format reactivity components in pcm
      const excessPcm = ((rb.excess ?? n.excessReactivity ?? 0) * 1e5).toFixed(1);
      const rodsPcm = (rb.controlRods * 1e5).toFixed(1);
      const dopplerPcm = (rb.doppler * 1e5).toFixed(1);
      const coolantTempPcm = (rb.coolantTemp * 1e5).toFixed(1);
      const coolantDensityPcm = (rb.coolantDensity * 1e5).toFixed(1);
      const boronPcm = ((rb.boron ?? 0) * 1e5).toFixed(1);
      const boronPpm = n.boronPpm ?? 0;

      // Estimated critical position: the rod insertion at which total
      // reactivity would be zero under CURRENT conditions (linear rod worth)
      const rhoNonRod = n.reactivity - rb.controlRods;
      let ecpHtml = '';
      if (n.controlRodWorth > 0) {
        const insertionAtCrit = n.regions ? 1 - positionOnCurve(n.regions.worthCurve, -rhoNonRod) : rhoNonRod / n.controlRodWorth; // fraction inserted
        if (insertionAtCrit < 0) {
          ecpHtml = '<span class="debug-warning">subcritical even with rods out</span>';
        } else if (insertionAtCrit > 1) {
          ecpHtml = '<span class="debug-warning">supercritical even with rods in</span>';
        } else {
          ecpHtml = `<span class="debug-value">${(insertionAtCrit * 100).toFixed(1)}% inserted</span>`;
        }
      }

      // Feedback coefficients (lattice-derived when the core specifies its
      // fuel design, otherwise preset/default values)
      const dopplerCoeff = (n.fuelTempCoeff * 1e5).toFixed(2);
      const coolantTempCoeff = (n.coolantTempCoeff * 1e5).toFixed(2);
      const densityCoeff = (n.coolantDensityCoeff * 1e5).toFixed(2);
      const rodWorthPcm = (n.controlRodWorth * 1e5).toFixed(0);

      // Diagnostic values
      const diag = n.diagnostics;
      const fuelTempC = (diag.fuelTemp - 273).toFixed(0);
      const coolantTempC = (diag.coolantTemp - 273).toFixed(0);
      const coolantRho = diag.coolantDensity.toFixed(1);
      const refCoolantRho = n.refCoolantDensity.toFixed(1);

      // Decay heat, derived from the live pools rather than from a stored
      // field. getReactorPowerState() is published every step by
      // HeatGenerationRateOperator, which is the one place that sums the
      // pools, so this cannot drift out of step with what the fuel is
      // actually being heated by.
      const rp = getReactorPowerState();
      const decayHeatHtml = rp.nominalPower > 0
        ? `<span class="debug-value">${(rp.decayHeatPower / rp.nominalPower * 100).toFixed(2)}% of rated</span>` +
          ` <span style="color: #888;">(${(rp.decayHeatPower / 1e6).toFixed(2)} MW)</span>`
        : '<span class="debug-warning">core has no rated power</span>';

      neutronicsDiv.innerHTML = `
        <span class="debug-label">Core:</span> <span class="debug-value">${n.coreId}</span><br>
        <span class="debug-label">Power:</span> ${formatValue(powerPct, '%', 100, 120)}<br>
        <span class="debug-label">Reactivity:</span> ${formatValue(parseFloat(rhoDisplay), ' pcm')}${n.latticeParams ? ' <span style="color: #888;" title="Reactivity evaluated directly from the lattice k_eff model at the live fuel temperature and coolant density (nonlinear); coefficients shown are slopes at the initial anchor">(lattice)</span>' : ''}<br>
        <span class="debug-label" style="margin-left: 10px; color: #888;" title="Built-in enrichment margin after burnable poison, at the initial anchor conditions${n.poisonWorth !== undefined ? `. Burnable poison worth ${(n.poisonWorth * 1e5).toFixed(0)} pcm` : ''}">Excess:</span> <span class="debug-value">${excessPcm} pcm</span>${n.poisonWorth ? ` <span style="color: #888;">(poison ${(n.poisonWorth * 1e5).toFixed(0)} pcm)</span>` : ''}<br>
        <span class="debug-label" style="margin-left: 10px; color: #888;" title="Total worth ${rodWorthPcm} pcm when fully inserted">Rods:</span> <span class="debug-value">${rodsPcm} pcm</span><br>
        ${n.regions && n.regions.banks.length > 1 ? `<span class="debug-label" style="margin-left: 10px; color: #888;" title="How far each rod bank is out of the core: 0% is all the way in">Banks out:</span> <span class="debug-value">${n.regions.banks.map((b, i) => `${(b.name ?? `Bank ${i + 1}`).replace(/&/g, '&amp;').replace(/</g, '&lt;')} ${(bankPosition(b, n.controlRodPosition) * 100).toFixed(0)}%${b.stuckAt !== undefined ? ' (stuck)' : ''}`).join(', ')}</span><br>` : ''}
        ${n.regions ? `<span class="debug-label" style="margin-left: 10px; color: #888;" title="What fuel temperature, coolant and the rest have changed since the start. The core is worked out part by part, and these act on each other, so they are not told apart. Rods are from their worth as the core was at the start.">Feedback:</span> <span class="debug-value">${((rb.together ?? 0) * 1e5).toFixed(1)} pcm</span><br>` : `<span class="debug-label" style="margin-left: 10px; color: #888;" title="Fuel temperature coefficient ${dopplerCoeff} pcm/K">Doppler:</span> <span class="debug-value">${dopplerPcm} pcm</span> (T=${fuelTempC}C, ${dopplerCoeff} pcm/K)<br>
        <span class="debug-label" style="margin-left: 10px; color: #888;" title="Coolant temperature coefficient ${coolantTempCoeff} pcm/K">Coolant T:</span> <span class="debug-value">${coolantTempPcm} pcm</span> (T=${coolantTempC}C, ${coolantTempCoeff} pcm/K)<br>
        <span class="debug-label" style="margin-left: 10px; color: #888;" title="Coolant density coefficient ${densityCoeff} pcm per kg/m³ — positive means voiding removes reactivity">Coolant ρ:</span> <span class="debug-value">${coolantDensityPcm} pcm</span> (ρ=${coolantRho}, ref=${refCoolantRho}, ${densityCoeff} pcm/(kg/m³))<br>
        ${rb.expansion !== undefined ? `<span class="debug-label" style="margin-left: 10px; color: #888;" title="The fuel lengthening with its temperature, the bundles moving apart as the steel that holds them warms, and the coolant round the core thinning or draining away">Expansion:</span> <span class="debug-value">${(rb.expansion * 1e5).toFixed(1)} pcm</span><br>` : ''}
        ${boronPpm > 0 || (rb.boron ?? 0) !== 0 ? `<span class="debug-label" style="margin-left: 10px; color: #888;" title="Soluble boron, worth scaled by in-core water density">Boron:</span> <span class="debug-value">${boronPcm} pcm</span> (${boronPpm.toFixed(0)} ppm)<br>` : ''}`}
        <span class="debug-label">Precursors:</span> ${formatValue(n.precursorConcentration, '')}<br>
        <span class="debug-label">Rod insertion:</span> ${formatValue((1 - n.controlRodPosition) * 100, '%')}<br>
        ${ecpHtml ? `<span class="debug-label" title="Rod position at which the core would be exactly critical under current conditions (linear rod worth)">Est. critical pos:</span> ${ecpHtml}<br>` : ''}
        <span class="debug-label" title="Fission-product decay heat from the 8-group pools, as a percentage of RATED power. Rated rather than current thermal power: after a trip the two converge and the ratio to thermal power pins itself at 100%, telling the operator nothing, whereas '1.2% of rated' is the figure a decay-heat removal system is sized against.">Decay heat:</span> ${decayHeatHtml}<br>
        <span class="debug-label">SCRAM:</span> ${n.scrammed ? '<span class="debug-danger">YES</span>' : 'No'}
      `;
    }
  }

  // Thermal nodes
  const thermalDiv = document.getElementById('debug-thermal');
  if (thermalDiv) {
    if (state.thermalNodes.size === 0) {
      thermalDiv.innerHTML = '<span style="color: #666; font-style: italic;">No thermal nodes</span>';
    } else {
      let html = '';
      // Once-through boiler bundles carry their tube metal as a row of fixed
      // zones - one line per bundle with the whole profile, not one per zone.
      const otsgZoneIds = new Set<string>();
      for (const [tubeId, tube] of state.flowNodes) {
        const zoneIds = tube.otsg?.metalNodeIds ?? (tube.sections && state.burstStates?.get(tubeId)?.wallNodeIds);
        if (!zoneIds) continue;
        const temps = zoneIds.map(z => state.thermalNodes.get(z)?.temperature ?? NaN);
        zoneIds.forEach(z => otsgZoneIds.add(z));
        html += `<span class="debug-label">${tubeId} metal:</span> ` +
          `<span class="debug-value" title="${tube.sections ? `Tube-metal temperature along the tubes, from the bottom or left end (or port 1 of a U-tube), in ${zoneIds.length} sections.` : `Tube-metal temperature along the bundle, feed end to steam end, in ${zoneIds.length} fixed zones. The water's economizer, boiling and superheat sections slide over these zones as their boundaries move.`}">` +
          `${temps.map(T => (T - 273).toFixed(0)).join(' ')} C</span><br>`;
      }
      for (const [id, node] of state.thermalNodes) {
        if (otsgZoneIds.has(id)) continue;
        const tempC = node.temperature - 273;
        const pctOfMax = (node.temperature / node.maxTemperature) * 100;
        const tempClass = pctOfMax > 95 ? 'debug-danger' : pctOfMax > 80 ? 'debug-warning' : 'debug-value';
        html += `<span class="debug-label">${id}:</span> <span class="${tempClass}">${tempC.toFixed(0)}C</span> (${pctOfMax.toFixed(0)}% max)`;
        // Melt fraction (derived from temperature) for nodes with melting data
        const melt = meltFraction(node);
        if (melt > 0.001) {
          html += ` <span class="debug-danger" title="Melt fraction (derived from temperature)">molten ${(melt * 100).toFixed(0)}%</span>`;
        }
        // Cladding oxidation progress
        if (node.oxidation && node.oxidation.oxidizedFraction > 0.001) {
          html += ` <span class="debug-warning" title="Fraction of Zr cladding oxidized (Zr + 2H₂O → ZrO₂ + 2H₂)">ox ${(node.oxidation.oxidizedFraction * 100).toFixed(0)}%</span>`;
        }
        // Steel rusted in steam or air
        const rust = steelOxidizedFraction(node);
        if (rust > 0.001) {
          html += ` <span class="debug-warning" title="Fraction of this steel oxidized by steam (Fe + H₂O → FeO + H₂) and air">ox ${(rust * 100).toFixed(1)}%</span>`;
        }
        const b = node.rodBundle;
        if (b && b.burst > 0.001) {
          html += ` <span class="debug-danger" title="How many of the fuel rods' claddings have burst under the gas inside them and let it out. Those that swelled first stand in the way of the flow.">rods burst ${(b.burst * 100).toFixed(0)}%</span>`;
        }
        if (node.corePlate && (node.corePlate.creep > 0.01 || node.corePlate.failed)) {
          html += ` <span class="debug-danger" title="The steel under the core creeps when it is hot. At 100% it lets go, and the core falls into the lower head.">${node.corePlate.failed ? 'GAVE WAY' : `creep ${(node.corePlate.creep * 100).toFixed(0)}%`}</span>`;
        }
        const shape = coreShape(state, node);
        if (shape && shape.standing < 0.999) {
          html += ` <span class="debug-danger" title="How many of the core's fuel rods still stand. The rest are a bed of rubble ${shape.rubbleHeight.toFixed(1)} m deep, which lets far less steam or water through. Oxidized rods come down after about an hour at 2230 °C, or 5 minutes at 2330 °C.">rods standing ${(shape.standing * 100).toFixed(0)}%</span>`;
        }
        // Fission products released from this fuel node
        const fp = node.fissionProducts;
        if (fp?.initial?.Xe && fp.initial.Xe > 0) {
          const releasedFrac = 1 - (fp.inventory.Xe ?? 0) / fp.initial.Xe;
          if (releasedFrac > 0.0001) {
            html += ` <span class="debug-danger" title="Fraction of noble-gas fission-product inventory released from the fuel">FP rel ${(releasedFrac * 100).toFixed(1)}%</span>`;
          }
        }
        // TRISO particles whose SiC barrier is gone (as-made defects plus
        // time-at-temperature failures) - only these can release
        if (fp?.trisoDefectFraction !== undefined) {
          const failed = trisoFailedFraction(fp.trisoDamage ?? 0, fp.trisoDefectFraction);
          const cls = failed > 1e-3 ? 'debug-danger' : failed > 2 * fp.trisoDefectFraction ? 'debug-warning' : 'debug-value';
          html += ` <span class="${cls}" title="TRISO particles with a failed SiC layer: the as-manufactured defect fraction plus particles that have used up their life at temperature. Intact particles hold all their fission products; only failed ones release. ${fp.trisoKernel === 'UCO' ? 'These are UCO kernels: failures are negligible at 1600 C, begin after ~200 h at 1800 C, and run away above ~2100 C.' : 'These are UO2 kernels, whose carbon monoxide corrodes the SiC: just under 1% fail in 300 h at 1600 C, about one in ten in 100 h at 1800 C.'}">SiC failed ${failed < 1e-3 ? failed.toExponential(1) : (failed * 100).toFixed(1) + '%'}</span>`;
        }
        // Melt pool inventories (corium / ex-vessel debris)
        if ((id.endsWith('-corium') || id.endsWith('-corium-ex')) && node.mass > 2) {
          html += ` <span class="debug-warning" title="Melt pool mass">${(node.mass / 1000).toFixed(1)} t</span>`;
          const metalMass = (node.metal?.zr ?? 0) + (node.metal?.fe ?? 0);
          if (metalMass > 1) {
            html += ` <span style="color: #888;" title="Unoxidized metal (Zr/Fe) in the melt - the MCCI reductant that turns concrete steam/CO₂ into H₂/CO">metal ${(metalMass / 1000).toFixed(1)} t</span>`;
          }
          if ((node.slagMass ?? 0) > 1) {
            html += ` <span style="color: #888;" title="Decomposed concrete stirred into the melt by MCCI, and rust off the steel in it (dilutes the decay heat)">slag ${((node.slagMass ?? 0) / 1000).toFixed(1)} t</span>`;
          }
        }
        // Pebble bed: pebbles that have drained out, and fuel particles whose
        // matrix cover has burned off where the oxidant got in
        if (node.pebbleBed) {
          const spilled = 1 - (coreBedFill(state, node.pebbleBed.coreId) ?? 1);
          if (spilled > 1e-4) {
            html += ` <span class="debug-danger" title="Share of the pebble bed that has drained out through a break at or below its bottom (a severed defuel chute) or through a hole in the core barrel's side. Spilled pebbles keep their decay heat and fission products and pile up in the room the break opens into.">spilled ${(spilled * 100).toFixed(1)}%</span>`;
          }
        }
        const layers = node.graphiteOxidation?.layers;
        if (layers) {
          const exposed = exposedParticleFraction(layers);
          const peak = Math.max(...layers.burnoff);
          if (peak > 1e-4) {
            html += ` <span class="${exposed > 0 ? 'debug-danger' : 'debug-warning'}" title="Oxidation burns a pebble bed where the oxidant gets in, not evenly: this is the burn-off of the worst-hit layer of pebbles. Each pebble's fuel sits behind a 5 mm fuel-free graphite shell (${(layers.shellFraction * 100).toFixed(0)}% of its carbon); once a layer burns past that, its TRISO particles are exposed to the gas.">worst layer burned ${(peak * 100).toFixed(1)}%${exposed > 0 ? `, particles exposed ${exposed < 1e-3 ? exposed.toExponential(1) : (exposed * 100).toFixed(1) + '%'}` : ''}</span>`;
          }
        }
        if (node.pebbleHeap && node.mass > 2) {
          html += ` <span class="debug-warning" title="Spilled pebbles piled on the floor of ${node.pebbleHeap.regionNodeId} (kernels counted separately). The heap is cooled from its surface and through its own packed-bed conduction, so a big hot heap stays hot - and burns if the room has oxygen.">${(node.mass / 1000).toFixed(2)} t of pebbles</span>`;
        }
        // Basemat erosion (MCCI ablation front)
        if (id.endsWith('-basemat') && node.initialMass && node.initialMass > node.mass + 1) {
          const depth = basematErodedDepth(state, id.slice(0, -'-basemat'.length));
          html += ` <span class="debug-danger" title="Concrete depth eroded by corium attack under the debris pool (structural basemat is ${node.characteristicLength.toFixed(1)} m thick)">eroded ${(depth * 100).toFixed(0)} cm</span>`;
        }
        html += '<br>';
      }
      thermalDiv.innerHTML = html;
    }
  }

  // Flow nodes
  const flowDiv = document.getElementById('debug-flow');
  if (flowDiv) {
    if (state.flowNodes.size === 0) {
      flowDiv.innerHTML = '<span style="color: #666; font-style: italic;">No flow nodes</span>';
    } else {
    let html = '';
    for (const [id, node] of state.flowNodes) {
      const tempC = node.fluid.temperature - 273.15;
      const pBar = node.fluid.pressure / 1e5;
      const massKg = node.fluid.mass;

      // Calculate NCG properties
      const ncgMoles = node.fluid.ncg ? totalMoles(node.fluid.ncg) : 0;
      let steamPBar = pBar;
      let ncgPBar = 0;
      if (ncgMoles > 0 && nodeGasVolume(node) > 0) {
        ncgPBar = (ncgMoles * R_GAS * node.fluid.temperature) / nodeGasVolume(node) / 1e5;
        steamPBar = Math.max(0, pBar - ncgPBar);
      }

      // Check for problematic values
      const tempClass = !isFinite(tempC) || tempC > 1000 ? 'debug-danger' :
                       tempC > 400 ? 'debug-warning' : 'debug-value';
      const massClass = !isFinite(massKg) || massKg < 1 ? 'debug-danger' :
                       massKg < 100 ? 'debug-warning' : 'debug-value';

      // === LINE 1: Node ID, phase, temperature, pressure, mass, quality ===
      html += `<b>${id}</b>: `;
      html += `<span class="${tempClass}">${formatTemp(tempC)}°C</span>, `;
      html += `${formatPressure(pBar)}bar`;
      if (ncgMoles > 0) {
        html += ` <span style="color: #8cf;">(P<sub>stm</sub>=${formatPressure(steamPBar)})</span>`;
      }
      html += `, <span class="${massClass}">${massKg.toFixed(0)}kg</span>, `;
      // Frost: below the triple point the water carries a solid fraction and
      // rides with the gas as an aerosol, so it reports phase 'vapor'. Say so
      // rather than letting it read as ordinary dry steam.
      const iceFrac = node.fluid.iceFraction ?? 0;
      if (iceFrac > 0) {
        html += `<span title="Ice-vapour aerosol below the triple point: the frost is well mixed with the gas, has no level, and a draw takes the mixture. Pressure shown is the sublimation pressure.">frost (${node.fluid.phase})</span>`;
      } else {
        html += `${node.fluid.phase}`;
      }
      if (node.fluid.phase === 'two-phase') {
        html += ` x=${(node.fluid.quality * 100).toFixed(1)}%`;
      }
      if (iceFrac > 0) {
        html += ` <span class="debug-warning" title="Mass fraction of this node's water that is solid ice">ice=${(iceFrac * 100).toFixed(1)}%</span>`;
      }
      const airborne = node.fluid.ncg ? aerosolMass(node.fluid.ncg) : 0;
      if (airborne > 1e-9) {
        const particles = (node.fluid.ncg?.AeroN ?? 0) * PARTICLES_PER_MOL;
        const dg = particles > 0 ? countMedianDiameter(airborne, particles) : 0;
        const tip = `Fission-product aerosol airborne in this space, and the count median diameter of ` +
          `its particles (the spread around it is taken to be log-normal, sigma 2). A cloud coarsens ` +
          `as its particles collide and stick, and the coarser it is the faster it rains out: tenths ` +
          `of a micron hangs for hours, a few microns for minutes.`;
        html += ` <span class="debug-warning" title="${tip}">aerosol ${(airborne * 1e3).toExponential(2)}g @ ${(dg * 1e6).toFixed(2)}&micro;m</span>`;
      }
      const depositedHere = node.deposited ? aerosolMass(node.deposited) : 0;
      if (depositedHere > 1e-6) {
        const classes = FP_CLASSES.filter(c => (node.deposited![c] ?? 0) > 0)
          .map(c => `${c} ${node.deposited![c].toExponential(2)} mol`).join(', ');
        html += ` <span class="debug-warning" title="Fission-product aerosol plated out onto this component's surfaces, or caught in a building's exhaust filters: ${classes}">dep ${(depositedHere * 1e3).toExponential(2)}g</span>`;
      }
      const burst = state.burstStates?.get(id);
      if (burst && !burst.isBurst && (burst.creepDamage ?? 0) > 0.01) {
        const dmgClass = burst.creepDamage! > 0.5 ? 'debug-danger' : 'debug-warning';
        html += ` <span class="${dmgClass}" title="Cumulative creep damage: the hot pressurized wall fails when this reaches 100%">creep ${(burst.creepDamage! * 100).toFixed(0)}%</span>`;
      }
      html += '<br>';

      // Anything but water: the water figures below mean nothing to it. What
      // matters is how far it is from freezing.
      const liquid = coolantOf(node);
      if (liquid !== WATER) {
        html += `<span style="font-size: 9px; color: #888; margin-left: 10px;">${liquid.name}, ρ=${formatDensity(massKg / node.volume)}, ` +
          `level ${(100 * nodeLiquidLevelFraction(node)).toFixed(1)}%, ` +
          (liquid.solidFraction(node.fluid.temperature) > 0 ? `<span class="debug-warning">${(100 * liquid.solidFraction(node.fluid.temperature)).toFixed(0)}% frozen</span>`
            : `${(node.fluid.temperature - liquid.freezes).toFixed(0)} K above freezing`) +
          (node.traceHeating ? `, trace heating ${node.heaterPowered === false ? 'without power' : `${(traceDemand(node) / 1e3).toFixed(1)} of ${(node.traceHeating / 1e3).toFixed(0)} kW`}` : '') +
          `${ncgMoles > 0 ? `, cover gas ${ncgMoles.toFixed(0)} mol` : ''}</span><br>`;
        continue;
      }

      // === LINE 2: Density (total), specific internal energy (steam), water state ===
      const rho = massKg / node.volume; // Total density (includes NCG mass, which is small)
      // Subtract NCG energy to get steam-only energy
      let steamEnergy = node.fluid.internalEnergy;
      if (ncgMoles > 0) {
        // The caloric model's own integral, so this matches exactly what the
        // node's state solve attributes to its non-condensibles
        const ncgEnergy = node.fluid.ncg
          ? mixtureEnergy(node.fluid.ncg, node.fluid.temperature)
          : ncgMoles * 20.8 * node.fluid.temperature;
        steamEnergy = Math.max(0, node.fluid.internalEnergy - ncgEnergy);
      }
      // Calculate steam mass (total mass minus NCG mass would require knowing NCG mass, but NCG is in moles)
      // For display, use total mass for u calculation (small error if NCG mass is significant)
      const steamMass = massKg; // Approximation - NCG mass is typically small
      const u_kJ = steamEnergy / Math.max(1, steamMass) / 1000;

      let rawP_bar = 0;
      try {
        const rawState = calculateWaterState(steamMass, steamEnergy, node.volume);
        rawP_bar = rawState.pressure / 1e5;
      } catch {
        // Water properties calculation can fail for extreme states
      }

      html += `<span style="font-size: 9px; color: #888; margin-left: 10px;">`;
      html += `ρ=${formatDensity(rho)}`;
      html += `, u=${u_kJ.toFixed(0)}kJ/kg`;
      html += ` (P<sub>sat</sub>=${formatPressure(rawP_bar)}bar)`;

      if (node.fluid.phase === 'two-phase') {
        // Calculate void fraction and liquid level
        const quality = node.fluid.quality ?? 0;
        if (quality > 0 && quality < 1) {
          const T_C = node.fluid.temperature - 273.15;
          const rho_f = T_C < 100 ? 1000 - 0.08 * T_C :
                       T_C < 300 ? 958 - 1.3 * (T_C - 100) :
                       Math.max(400, 700 - 2.5 * (T_C - 300));
          const P_sat = steamPBar * 1e5; // Use steam partial pressure for vapor density
          const T_K = node.fluid.temperature;
          const rho_g = P_sat * 0.018 / (R_GAS * T_K);

          const v_vapor = quality / Math.max(0.01, rho_g);
          const v_liquid = (1 - quality) / rho_f;
          const voidFraction = v_vapor / (v_vapor + v_liquid);
          const voidClass = voidFraction > 0.99 ? 'debug-danger' :
                           voidFraction > 0.9 ? 'debug-warning' : 'debug-value';
          html += `, <span class="${voidClass}">α=${(voidFraction * 100).toFixed(1)}%</span>`;

          // Liquid level
          const liquidMass = node.fluid.mass * (1 - quality);
          const liquidVolume = liquidMass / rho_f;
          const nodeHeight = node.height ?? Math.cbrt(node.volume);
          const baseArea = node.volume / nodeHeight;
          const liquidLevel = liquidVolume / baseArea;
          html += `, lvl=${liquidLevel.toFixed(3)}m (${(liquidLevel / nodeHeight * 100).toFixed(1)}%)`;
        }

        // Separation factor
        const sep = node.separation;
        if (sep !== undefined && sep !== null) {
          const sepClass = sep > 0.8 ? 'debug-value' : sep > 0.3 ? 'debug-warning' : 'debug-danger';
          html += `, <span class="${sepClass}">sep=${(sep * 100).toFixed(0)}%</span>`;
        }
      }
      html += `</span><br>`;

      // === LINE 3: Saturation margin (specific volume, distance to dome) ===
      // When NCG is present, steam only occupies part of the volume
      // V_steam = V_total - V_ncg, where V_ncg = n*R*T/P_ncg (but NCG and steam share the space)
      // Actually for ideal gas mixture, each component occupies the full volume at its partial pressure
      // So v_steam = V_total / m_steam is correct IF we use steam mass, not total mass
      // But we're using total mass as approximation. For display, note when NCG is significant.
      const v_m3kg = node.volume / massKg; // Approximate - uses total mass
      const u_Jkg = steamEnergy / steamMass;
      const P_sat_T = saturationPressure(node.fluid.temperature);
      const satDist = distanceToSaturationLine(u_Jkg, v_m3kg);
      const ncgSignificant = ncgPBar > 0.1; // More than 0.1 bar NCG

      const absDistance = Math.abs(satDist.distance);
      const distClass = satDist.distance < 0 ? 'debug-danger' :
                       absDistance < 50 ? 'debug-warning' : 'debug-value';

      html += `<span style="font-size: 9px; color: #888; margin-left: 10px;">`;
      html += `v=${satDist.v_mLkg.toFixed(1)}`;
      html += `, v<sub>f</sub>=${satDist.v_f_closest.toFixed(1)}`;
      html += `, P<sub>sat</sub>(T)=${formatPressure(P_sat_T/1e5)}bar`;
      html += `, <span class="${distClass}">Δsat=${satDist.distance >= 0 ? '+' : ''}${satDist.distance.toFixed(1)}</span>`;
      if (ncgSignificant) {
        html += ` <span style="color: #f80;" title="NCG pressure significant - saturation values approximate">⚠</span>`;
      }
      html += `</span>`;

      // === LINE 4 (optional): NCG details if present ===
      if (ncgMoles > 0 && node.fluid.ncg) {
        html += `<br><span style="font-size: 9px; color: #fca; margin-left: 10px;">`;
        html += `NCG: ${ncgMoles.toFixed(1)} mol, P<sub>ncg</sub>=${formatPressure(ncgPBar)}bar`;
        // Show species breakdown
        const species: string[] = [];
        for (const gas of ALL_GAS_SPECIES) {
          const moles = node.fluid.ncg[gas];
          if (moles && moles > 0.01) {
            const frac = moles / ncgMoles;
            const partialP = (moles * R_GAS * node.fluid.temperature) / nodeGasVolume(node) / 1e5;
            species.push(`${gas}:${(frac * 100).toFixed(0)}%/${formatPressure(partialP)}bar`);
          }
        }
        if (species.length > 0) {
          html += ` (${species.join(', ')})`;
        }
        html += `</span>`;
      }
      html += '<br>';
    }

    // === FLOW CONNECTIONS ===
    html += '<br><b>Flow connections:</b><br>';
    for (const conn of state.flowConnections) {
      const flowClass = !isFinite(conn.massFlowRate) ? 'debug-danger' :
                       Math.abs(conn.massFlowRate) < 0.01 ? 'debug-warning' : 'debug-value';

      // Get node pressures for ΔP display (including hydrostatic at connection elevation)
      const fromNode = state.flowNodes.get(conn.fromNodeId);
      const toNode = state.flowNodes.get(conn.toNodeId);
      const P_from = fromNode ? pressureAtEnd(fromNode, conn, true) / 1e5 : 0;
      const P_to = toNode ? pressureAtEnd(toNode, conn, false) / 1e5 : 0;
      const dP = P_from - P_to;

      // Show flow phase indicator with color
      let phaseIndicator = '';
      if (conn.currentFlowPhase) {
        const phaseColor = conn.currentFlowPhase === 'vapor' ? '#aaf'
          : conn.currentFlowPhase === 'liquid' ? '#8cf'
          : '#ccc';
        const phaseAbbrev = conn.currentFlowPhase === 'vapor' ? 'V'
          : conn.currentFlowPhase === 'liquid' ? 'L'
          : 'M';
        phaseIndicator = `<span style="color: ${phaseColor}; font-size: 9px;">[${phaseAbbrev}]</span> `;
      }

      html += `${conn.fromNodeId} → ${conn.toNodeId}: ${phaseIndicator}`;
      html += `<span class="${flowClass}">${formatFlow(conn.massFlowRate)} kg/s</span>`;

      // Show steady-state target in parentheses if different from actual
      if (conn.inertance && conn.inertance > 0 && conn.steadyStateFlow !== undefined) {
        const diff = Math.abs(conn.steadyStateFlow - conn.massFlowRate);
        if (diff > 0.1) {
          const steadyClass = diff > 10 ? 'debug-warning' : 'debug-value';
          html += ` <span class="${steadyClass}" style="font-size: 9px;">(target: ${formatFlow(conn.steadyStateFlow)})</span>`;
        }
      }

      // Show pressure difference
      const dPClass = Math.abs(dP) > 10 ? 'debug-warning' : 'debug-value';
      html += ` <span class="${dPClass}" style="font-size: 9px; color: #aaa;">ΔP=${dP >= 0 ? '+' : ''}${formatPressure(dP)}bar</span>`;

      // Show pump info
      for (const [pumpId, pump] of state.components.pumps) {
        if (pumpDrives(pump, conn.id) && pump.effectiveSpeed > 0) {
          const flowIsForward = conn.massFlowRate >= 0;
          const upstreamId = flowIsForward ? conn.fromNodeId : conn.toNodeId;
          const upstreamNode = state.flowNodes.get(upstreamId);
          const rho = upstreamNode ? upstreamNode.fluid.mass / upstreamNode.volume : 750;
          const dP_pump = pumpHeadPressure(pump, pumpDischargeFlow(pump, state.flowConnections), rho) / 1e5;
          html += ` <span style="color: #8af; font-size: 9px;">[${pumpId}: ${dP_pump >= 0 ? '+' : ''}${dP_pump.toFixed(1)}bar]</span>`;
        }
      }

      // Mark break connections
      if (conn.isBreakConnection) {
        html += ` <span style="color: #f66; font-size: 9px;">[BREAK]</span>`;
      }

      // Mark choked flow (read from debug object since rate operators work on cloned state).
      // machNumber is the THROAT Mach, i.e. the flow as a fraction of critical,
      // so a choked connection reads exactly 1.00 - it is not the bulk velocity
      // in the pipe, which on a throttled line is far lower.
      const isChoked = conn.debug?.isChoked ?? conn.isChoked;
      const machNumber = conn.debug?.machNumber ?? conn.machNumber;
      if (isChoked) {
        html += ` <span style="color: #f90; font-size: 9px; font-weight: bold;" ` +
          `title="Throat is sonic: flow is at the critical mass flux and no longer responds to downstream pressure. ` +
          `Ma is measured AT THE THROAT (flow / critical flow), not the bulk pipe velocity.">` +
          `[CHOKED Ma=${(machNumber ?? 1).toFixed(2)}]</span>`;
      } else if (machNumber !== undefined && machNumber > 0.3) {
        // Show throat Mach for high-speed vapor flow even if not choked
        html += ` <span style="color: #cc8; font-size: 9px;" ` +
          `title="Throat Mach number: flow as a fraction of the critical (choked) mass flow. Reaches 1.00 when the throat goes sonic.">` +
          `Ma=${machNumber.toFixed(2)}</span>`;
      }

      html += '<br>';

      // Show momentum debug info on second line if available
      if (conn.debug) {
        const d = conn.debug;
        const phaseColor = d.flowPhase === 'vapor' ? '#aaf' : d.flowPhase === 'liquid' ? '#8cf' : '#ccc';
        const accelSign = d.dMassFlowRate >= 0 ? '+' : '';

        // Format dṁ/dt with appropriate precision
        let dMdtStr: string;
        const absDMdt = Math.abs(d.dMassFlowRate);
        if (absDMdt < 1) {
          dMdtStr = d.dMassFlowRate.toFixed(2);
        } else if (absDMdt < 100) {
          dMdtStr = d.dMassFlowRate.toFixed(1);
        } else if (absDMdt < 10000) {
          dMdtStr = d.dMassFlowRate.toFixed(0);
        } else {
          dMdtStr = (d.dMassFlowRate / 1000).toFixed(1) + 'k';
        }

        // Show why flow is accelerating or decelerating
        const drivingBar = d.dP_driving / 1e5;
        const frictionBar = d.dP_friction / 1e5;

        html += `<span style="font-size: 9px; color: #888; margin-left: 20px;">` +
          `<span style="color: ${phaseColor};">${d.flowPhase}</span> ` +
          `ρ=${d.rho_flow.toFixed(1)}kg/m³, ` +
          `dṁ/dt=${accelSign}${dMdtStr}kg/s² ` +
          `<span style="color: #666;">(driving=${drivingBar >= 0 ? '+' : ''}${formatPressure(drivingBar)}bar, ` +
          `friction=${formatPressure(frictionBar)}bar)</span>` +
          `</span><br>`;
      }
    }

    // Show total mass for conservation check (exclude boundary nodes like atmosphere)
    // Break down by substance: water/steam vs NCG species
    let totalWaterMass = 0;
    const otherLiquids: Record<string, number> = {}; // kg by name
    let totalEnergy = 0;
    const ncgTotals: Record<string, number> = {}; // moles by species

    for (const [, node] of state.flowNodes) {
      // Skip boundary nodes (atmosphere, etc.) - they have effectively infinite mass/energy
      if (node.isBoundary) continue;
      const held = coolantOf(node);
      if (held === WATER) totalWaterMass += node.fluid.mass;
      else otherLiquids[held.name] = (otherLiquids[held.name] ?? 0) + node.fluid.mass;
      totalEnergy += node.fluid.internalEnergy;

      // Sum up NCG by species
      if (node.fluid.ncg) {
        for (const species of ALL_GAS_SPECIES) {
          const moles = node.fluid.ncg[species];
          if (species === 'H2O') {   // steam over salt or metal is water too
            totalWaterMass += (moles ?? 0) * M_H2O_KG_PER_MOL;
          } else if (moles && moles > 0) {
            ncgTotals[species] = (ncgTotals[species] || 0) + moles;
          }
        }
      }
    }

    // Get atmosphere release info
    const atmoRelease = state.atmosphereRelease;
    const releasedWater = atmoRelease ? atmoRelease.totalMass : 0;
    const releasedEnergy = atmoRelease ? atmoRelease.totalEnergy : 0;

    // Water/steam mass
    html += `<br><b>Mass inventory:</b><br>`;
    html += `<span class="debug-label">H₂O:</span> <span class="debug-value">${(totalWaterMass / 1000).toFixed(2)} tons</span>`;
    if (releasedWater > 0) {
      const steamT = (atmoRelease!.steamMass / 1000).toFixed(2);
      const liquidT = (atmoRelease!.liquidMass / 1000).toFixed(2);
      const tip = `Water that has left the modeled system through a boundary node ` +
        `(atmosphere), totalled over the run: ${steamT}t as steam, ${liquidT}t as liquid. ` +
        `The H₂O figure counts only what is still inside the plant, so the two together ` +
        `are what the run started with plus any makeup - that is the mass conservation check.`;
      html += ` <span style="color: #f88;" title="${tip}">(+${(releasedWater / 1000).toFixed(2)}t released)</span>`;
    }
    html += `<br>`;

    for (const [name, kg] of Object.entries(otherLiquids)) {
      const lying = [...state.spills?.values() ?? []].filter(b => coolantById(b.coolant).name === name);
      const spilled = lying.map(b => {
        const { temperature, solid, area, depth } = spillState(state, b), room = state.flowNodes.get(b.nodeId)!;
        return `<br>&nbsp;&nbsp;<span class="debug-danger" title="Run out of the plant and lying there. It gives its heat to the air and walls over it, not yet to the floor.">` +
          `${(b.mass / 1000).toFixed(2)} tons ${room.isBoundary ? 'on the ground' : `on the floor of ${room.label ?? room.id}`}: ` +
          `${(temperature - 273.15).toFixed(0)}°C${solid > 0.01 ? `, ${(solid * 100).toFixed(0)}% set` : ''}, ${area.toFixed(0)} m², ${(depth * 100).toFixed(1)} cm deep</span>`;
      }).join('');
      html += `<span class="debug-label">${name}:</span> <span class="debug-value">${(kg / 1000).toFixed(2)} tons</span>${spilled}<br>`;
    }

    // NCG breakdown
    const ncgSpeciesList = Object.entries(ncgTotals).filter(([, moles]) => moles > 0.1);
    if (ncgSpeciesList.length > 0) {
      for (const [species, moles] of ncgSpeciesList) {
        // Convert moles to mass: m = n * M (molecular weight in kg/mol)
        const M = GAS_PROPERTIES[species as keyof typeof GAS_PROPERTIES]?.molecularWeight || 0.029;
        const massKg = moles * M;
        html += `<span class="debug-label">${species}:</span> <span class="debug-value">${moles.toFixed(1)} mol</span> <span style="color: #888;">(${massKg.toFixed(1)} kg)</span><br>`;
      }
    }

    // Radiological source term: NCG that has crossed a boundary node
    const envRelease = state.environmentalRelease;
    if (envRelease) {
      const envSpecies = Object.entries(envRelease).filter(([, moles]) => (moles as number) > 1e-6);
      if (envSpecies.length > 0) {
        html += `<b>Released to environment:</b><br>`;
        for (const [species, moles] of envSpecies) {
          const isRadioactive = species === 'Xe' || species === 'CsI';
          const cls = isRadioactive ? 'debug-danger' : 'debug-value';
          html += `<span class="debug-label">${species}:</span> <span class="${cls}">${(moles as number).toFixed(3)} mol</span><br>`;
        }
      }
    }

    // Total energy
    html += `<span class="debug-label">Energy:</span> <span class="debug-value">${(totalEnergy / 1e9).toFixed(2)} GJ</span>`;
    if (releasedEnergy > 0) {
      const tip = `Enthalpy carried out through a boundary node, totalled over the run - ` +
        `water and gas together, since both came off the same node energy. It is enthalpy, ` +
        `not internal energy: a draw takes its flow work with it, which is what the donor ` +
        `was debited.`;
      html += ` <span style="color: #f88;" title="${tip}">(+${(releasedEnergy / 1e9).toFixed(2)} GJ released)</span>`;
    }
    html += `<br>`;

    // Show energy diagnostics if available
    if (state.energyDiagnostics) {
      const diag = state.energyDiagnostics;
      html += '<br><b>Energy Balance:</b><br>';
      html += `<span class="debug-label">Heat gen:</span> ${formatValue(diag.heatGenerationTotal / 1e6, ' MW')}<br>`;
      html += `<span class="debug-label">Fuel→Core:</span> ${formatValue(diag.fuelToCoreCoolant / 1e6, ' MW')}<br>`;
      html += `<span class="debug-label">Core→SG:</span> ${formatValue(diag.coreCoolantToSG / 1e6, ' MW')}<br>`;

      // Get turbine and condenser state
      const turbineStats = getTurbineCondenserState();
      html += '<br><b>Power Conversion:</b><br>';
      html += `<span class="debug-label">Turbine:</span> ${formatValue(turbineStats.turbinePower / 1e6, ' MW')} (electric)<br>`;
      html += `<span class="debug-label">Condenser:</span> ${formatValue(-turbineStats.condenserHeatRejection / 1e6, ' MW')} (removed)<br>`;
      html += `<span class="debug-label">Pump work:</span> ${formatValue(turbineStats.feedwaterPumpWork / 1e6, ' MW')} (added)<br>`;
      html += `<span class="debug-label">Net power:</span> ${formatValue(turbineStats.netPower / 1e6, ' MW')}<br>`;

      // Energy balance check
      const energyIn = diag.heatGenerationTotal + turbineStats.feedwaterPumpWork;
      const energyOut = turbineStats.turbinePower + turbineStats.condenserHeatRejection;
      const imbalance = energyIn - energyOut;
      const imbalanceClass = Math.abs(imbalance) > 10e6 ? 'debug-danger' :
                            Math.abs(imbalance) > 1e6 ? 'debug-warning' : 'debug-value';
      html += `<span class="debug-label">Imbalance:</span> <span class="${imbalanceClass}">${formatValue(imbalance / 1e6, ' MW')}</span><br>`;

      // Show all heat transfer connections
      html += '<br><b>Heat transfers:</b><br>';
      for (const [connId, rate] of diag.heatTransferRates) {
        const rateClass = Math.abs(rate) > 1e9 ? 'debug-danger' :
          Math.abs(rate) > 1e8 ? 'debug-warning' : 'debug-value';
        html += `<span style="font-size: 10px;">${connId}: <span class="${rateClass}">${(rate / 1e6).toFixed(2)} MW</span></span><br>`;
      }
    }

    flowDiv.innerHTML = html;

    // Store current pressures for next update to show transitions
    previousPressures.clear();
    for (const [id, node] of state.flowNodes) {
      previousPressures.set(id, node.fluid.pressure);
    }
    } // end else (flowNodes.size > 0)
  }

  // Operator timing
  const operatorsDiv = document.getElementById('debug-operators');
  if (operatorsDiv) {
    let html = '';
    let total = 0;
    for (const [name, time] of metrics.operatorTimes) {
      total += time;
      const timeClass = time > 10 ? 'debug-danger' : time > 5 ? 'debug-warning' : 'debug-value';
      html += `<span class="debug-label">${name}:</span> <span class="${timeClass}">${time.toFixed(2)}ms</span><br>`;
    }
    html += `<span class="debug-label">Total:</span> ${formatValue(total, 'ms', 10, 20)}<br>`;

    // Detailed profiling breakdown
    const waterProfile = getWaterPropsProfile();

    if (waterProfile.calculateStateCalls > 0) {
      html += '<br><b>Water props breakdown:</b><br>';
      const actualComputations = waterProfile.calculateStateCalls - waterProfile.calculateStateCacheHits;
      const hitRate = waterProfile.calculateStateCacheHits / waterProfile.calculateStateCalls * 100;
      const avgStateTime = actualComputations > 0 ? waterProfile.calculateStateTime / actualComputations : 0;
      html += `<span style="font-size: 10px; margin-left: 8px;">calcState: ${waterProfile.calculateStateTime.toFixed(2)}ms (${waterProfile.calculateStateCalls} calls, ${hitRate.toFixed(0)}% cache hit)</span><br>`;
      if (actualComputations > 0) {
        html += `<span style="font-size: 10px; margin-left: 8px;">  computed: ${actualComputations} (${(avgStateTime * 1000).toFixed(1)}µs avg)</span><br>`;
      }
      if (waterProfile.pressureFeedbackCalls > 0) {
        const avgFbTime = waterProfile.pressureFeedbackTime / waterProfile.pressureFeedbackCalls;
        html += `<span style="font-size: 10px; margin-left: 8px;">pressureFb: ${waterProfile.pressureFeedbackTime.toFixed(2)}ms (${waterProfile.pressureFeedbackCalls} calls, ${(avgFbTime * 1000).toFixed(1)}µs avg)</span><br>`;
      }
    }

    // Solver-level profiling (shows where ALL time goes)
    const solverProfile = getSolverProfile();
    if (solverProfile.frameCount > 0) {
      html += '<br><b>Solver breakdown:</b><br>';
      html += `<span style="font-size: 10px; margin-left: 8px;">total: ${solverProfile.totalFrameTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">operators: ${solverProfile.operatorApplyTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">cloneState: ${solverProfile.cloneStateTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">maxStableDt: ${solverProfile.maxStableDtTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">capture: ${solverProfile.captureStateTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">compare: ${solverProfile.compareStateTime.toFixed(2)}ms</span><br>`;
      html += `<span style="font-size: 10px; margin-left: 8px;">sanitize: ${solverProfile.sanitizeTime.toFixed(2)}ms</span><br>`;
      const otherClass = solverProfile.otherTime > 5 ? 'debug-warning' : 'debug-value';
      html += `<span style="font-size: 10px; margin-left: 8px;">other: <span class="${otherClass}">${solverProfile.otherTime.toFixed(2)}ms</span></span><br>`;
    }

    operatorsDiv.innerHTML = html;

    // Reset profiling accumulators after each display update
    resetWaterPropsProfile();
    resetSolverProfile();
  }

  // Solver readouts in the status bar, one fixed slot each
  const setText = (id: string, text: string): void => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  // Whole milliseconds are plenty until the number gets small
  const ms = (x: number): string => `${x.toFixed(x >= 10 ? 0 : x >= 1 ? 1 : 2)} ms`;
  setText('perf-dt', `dt: ${ms(metrics.actualDt * 1000)} (took ${ms(metrics.avgStepWallTime)})`);
  // Every value this can take is explained in #perf-limit's tooltip (index.html)
  setText('perf-limit', `Limit: ${metrics.dtLimitedBy}`);
}

/**
 * Update the core-damage / radiological-release banner in the sim controls.
 * Hidden until fuel starts melting or fission products escape the fuel;
 * escalates to red once activity reaches the environment.
 */
export function updateCoreDamageIndicator(state: SimulationState): void {
  const el = document.getElementById('core-damage-indicator');
  if (!el) return;

  // Mass-weighted melt fraction and FP release over fuel nodes
  let fuelMass = 0;
  let moltenMass = 0;
  let fpInitialNoble = 0;
  let fpInitialVolatile = 0;
  let fpNobleInFuel = 0;
  let fpVolatileInFuel = 0;
  let relocatedMass = 0;
  let exVesselMass = 0;
  let mcciDepth = 0;          // deepest concrete erosion over all buildings (m)
  let basematThickness = 0;   // structural thickness of that basemat (m)
  for (const [id, node] of state.thermalNodes) {
    if (node.fissionProducts) {
      fuelMass += node.mass;
      moltenMass += node.mass * meltFraction(node);
      const fpHere = node.fissionProducts;
      fpInitialNoble += fpHere.initial?.Xe ?? fpHere.inventory.Xe ?? 0;
      fpInitialVolatile += fpTotal(fpHere.initial, FP_CLASSES) || fpTotal(fpHere.inventory, FP_CLASSES);
      fpNobleInFuel += fpHere.inventory.Xe ?? 0;
      fpVolatileInFuel += fpTotal(fpHere.inventory, FP_CLASSES);
    } else if (id.endsWith('-corium') && node.mass > 2) {
      // Relocated melt counts as molten core mass (it carries no
      // fissionProducts record - inventory stays booked on the fuel node)
      fuelMass += node.mass;
      moltenMass += node.mass;
      relocatedMass += node.mass;
    } else if (id.endsWith('-corium-ex') && node.mass > 2) {
      // Ex-vessel debris: fuel oxide counts toward core mass; the slag and
      // steel mixed in do not
      const oxide = Math.max(0, node.mass - (node.metal?.zr ?? 0) -
        (node.metal?.fe ?? 0) - (node.slagMass ?? 0));
      fuelMass += oxide;
      moltenMass += oxide;
      exVesselMass += node.mass;
    } else if (id.endsWith('-basemat')) {
      const buildingId = id.slice(0, -'-basemat'.length);
      const depth = basematErodedDepth(state, buildingId);
      if (depth > mcciDepth) {
        mcciDepth = depth;
        basematThickness = node.characteristicLength;
      }
    }
  }

  const meltFrac = fuelMass > 0 ? moltenMass / fuelMass : 0;
  const fpReleasedFrac = fpInitialNoble > 0 ? 1 - fpNobleInFuel / fpInitialNoble : 0;

  const envXe = state.environmentalRelease?.Xe ?? 0;
  const envCsI = fpClassMoles(state.environmentalRelease);
  const envXeFrac = fpInitialNoble > 0 ? envXe / fpInitialNoble : 0;
  const envCsIFrac = fpInitialVolatile > 0 ? envCsI / fpInitialVolatile : 0;

  const lines: string[] = [];
  if (meltFrac > 0.001) {
    lines.push(`☢ FUEL MELTING: ${(meltFrac * 100).toFixed(0)}% of core`);
  }
  if (relocatedMass > 0 && fuelMass > 0) {
    lines.push(`☢ CORE SLUMPING: ${((relocatedMass / fuelMass) * 100).toFixed(0)}% relocated to lower head`);
  }
  if (exVesselMass > 0) {
    lines.push(`☢ VESSEL BREACH: ${(exVesselMass / 1000).toFixed(1)} t of corium on the containment floor`);
  }
  if (mcciDepth > 0.005) {
    lines.push(mcciDepth > basematThickness
      ? `☢ BASEMAT MELT-THROUGH: corium eroded ${mcciDepth.toFixed(2)} m of ${basematThickness.toFixed(1)} m basemat - melt in the ground`
      : `☢ CONCRETE ATTACK (MCCI): ${(mcciDepth * 100).toFixed(0)} cm of ${basematThickness.toFixed(1)} m basemat eroded`);
  }
  if (fpReleasedFrac > 0.0005) {
    lines.push(`☢ FISSION PRODUCTS ESCAPING FUEL: ${(fpReleasedFrac * 100).toFixed(1)}%`);
  }
  const envReleaseSignificant = envXeFrac > 0.0001 || envCsIFrac > 0.0001;
  if (envReleaseSignificant) {
    lines.push(`☢ RELEASE TO ENVIRONMENT: Xe ${(envXeFrac * 100).toFixed(1)}%, CsI ${(envCsIFrac * 100).toFixed(2)}% of inventory`);
  }

  if (lines.length === 0) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  // Escalate color: orange for in-plant damage, red once the environment is contaminated
  el.style.color = envReleaseSignificant ? '#d00' : '#e80';
  el.innerHTML = lines.join('<br>');
}

/**
 * Check for NaN/Infinity in simulation state and report issues
 */
export function checkSimulationSanity(state: SimulationState): { ok: boolean; issues: string[] } {
  const issues: string[] = [];

  // Check thermal nodes
  for (const [id, node] of state.thermalNodes) {
    if (!isFinite(node.temperature)) {
      issues.push(`Thermal node '${id}' has invalid temperature: ${node.temperature}`);
    }
    if (node.temperature < 0) {
      issues.push(`Thermal node '${id}' has negative temperature: ${node.temperature}`);
    }
    if (node.temperature > 10000) {
      issues.push(`Thermal node '${id}' has extreme temperature: ${node.temperature}K`);
    }
  }

  // Check flow nodes
  for (const [id, node] of state.flowNodes) {
    if (!isFinite(node.fluid.temperature)) {
      issues.push(`Flow node '${id}' has invalid temperature: ${node.fluid.temperature}`);
    }
    if (!isFinite(node.fluid.mass)) {
      issues.push(`Flow node '${id}' has invalid mass: ${node.fluid.mass}`);
    }
    if (node.fluid.mass <= 0) {
      issues.push(`Flow node '${id}' has non-positive mass: ${node.fluid.mass}`);
    }
    if (!isFinite(node.fluid.pressure)) {
      issues.push(`Flow node '${id}' has invalid pressure: ${node.fluid.pressure}`);
    }
  }

  // Check flow connections
  for (const conn of state.flowConnections) {
    if (!isFinite(conn.massFlowRate)) {
      issues.push(`Flow connection '${conn.id}' has invalid flow rate: ${conn.massFlowRate}`);
    }
    if (Math.abs(conn.massFlowRate) > 1e6) {
      issues.push(`Flow connection '${conn.id}' has extreme flow rate: ${conn.massFlowRate} kg/s`);
    }
  }

  // Check neutronics
  if (!isFinite(state.neutronics.power)) {
    issues.push(`Neutronics has invalid power: ${state.neutronics.power}`);
  }
  if (state.neutronics.power < 0) {
    issues.push(`Neutronics has negative power: ${state.neutronics.power}`);
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

/**
 * Initialize debug panel toggle
 */
export function initDebugPanel(): void {
  const toggleBtn = document.getElementById('toggle-debug');
  const panel = document.getElementById('debug-panel');

  if (toggleBtn && panel) {
    // Collapsed by default: the debug panel is a developer tool, not part of
    // the normal play surface. Click "Show" to expand it.
    panel.classList.add('collapsed');
    toggleBtn.textContent = 'Show';
    document.getElementById('app')?.classList.add('debug-collapsed');

    toggleBtn.addEventListener('click', () => {
      panel.classList.toggle('collapsed');
      const collapsed = panel.classList.contains('collapsed');
      toggleBtn.textContent = collapsed ? 'Show' : 'Hide';
      // Signal layout state so the component detail dialog can take the
      // right edge while the debug panel is collapsed (see style.css)
      document.getElementById('app')?.classList.toggle('debug-collapsed', collapsed);
    });
  }

  // Component detail panel close button
  const closeBtn = document.getElementById('close-detail');
  const detailPanel = document.getElementById('component-detail');

  if (closeBtn && detailPanel) {
    closeBtn.addEventListener('click', () => {
      detailPanel.classList.add('hidden');
    });
  }
}

// Import Connection type for plant connections
import { Connection } from './types';

/**
 * Update the component detail panel with selected component info
 */
/**
 * Suffix for pressure rows in the component detail panel: the component's
 * design rating next to the live value, red when exceeded.
 *
 * The rating is a GAUGE figure and the row beside it is absolute, so the
 * comparison is made at the absolute pressure the rating is reached at
 * (components.ts designPressureAbsBar) and the row says which is which. On a
 * building that is the whole question: a cavity rated 0.88 bar gauge is doing
 * nothing at ambient, and comparing it to 1.01 bar absolute called it
 * exceeded.
 */
function designPressureNote(
  node: FlowNode, designBar: number | undefined, simState: SimulationState
): string {
  if (designBar === undefined || !isFinite(designBar)) return '';
  const absBar = designPressureAbsBar(node, designBar, simState);
  const over = node.fluid.pressure / 1e5 > absBar;
  return ` <span style="color: ${over ? '#f55' : '#8899aa'}; font-size: 10px;"` +
    ` title="Design pressure rating, gauge - reached at ${absBar.toFixed(2)} bar absolute` +
    `${over ? ' - EXCEEDED' : ''}">/ ${designBar} bar(g) design</span>`;
}

/** What passes through a building's walls now, each way. */
function leakSection(buildingId: string, state: SimulationState): string {
  const leaks = state.flowConnections.filter(c => c.leak?.buildingId === buildingId);
  if (leaks.length === 0) return '';
  let into = 0, out = 0;
  for (const c of leaks) { out += Math.max(0, c.massFlowRate); into += Math.max(0, -c.massFlowRate); }
  for (const leg of exchangeLegs(state)) {
    if (leg.conn.leak?.buildingId !== buildingId) continue;
    if (leg.fromIsDonor) out += leg.massFlow; else into += leg.massFlow;
  }
  const row = (label: string, kgs: number, title: string) =>
    `<div class="detail-row"><span class="detail-label" title="${title}">${label}:</span><span class="detail-value">${Number(kgs.toPrecision(2))} kg/s</span></div>`;
  return '<div class="detail-section"><div class="detail-section-title">Leakage</div>' +
    row('Out through walls', out, 'Leaving by the gaps in the walls and roof, unfiltered. Pressure inside, heat (out near the top) and wind (out on the sheltered sides) all drive it; an exhaust fan strong enough stops it.') +
    row('In through walls', into, 'Outside air coming in by the same gaps.') + '</div>';
}

/** A building's exhaust fan: its button, what it draws, the vacuum, the filters. */
function exhaustSection(buildingId: string, state: SimulationState): string {
  const fans = fansOf(state, buildingId);
  if (fans.length === 0) return '';
  const row = (label: string, value: string, title: string, bad = false) =>
    `<div class="detail-row"><span class="detail-label" title="${title}">${label}:</span><span class="detail-value"${bad ? ' style="color: #f55;"' : ''}>${value}</span></div>`;
  const outside = state.flowNodes.get('atmosphere')!;
  let flow = 0, least = Infinity, drop = 0, filters = 'none', burst = false;
  for (const fan of fans) {
    const duct = state.flowConnections.find(c => c.id === fan.connectedFlowPath)!;
    const room = state.flowNodes.get(duct.fromNodeId)!;
    flow += duct.massFlowRate / 1.2;
    const z = room.elevation + room.height! / 2;
    least = Math.min(least, pressureAtConnection(outside, z - outside.elevation) - pressureAtConnection(room, room.height! / 2));
    if (duct.exhaust!.filter) {
      burst ||= duct.exhaust!.filter.burst;
      drop = Math.max(drop, filterDrop(state, duct));
      filters = burst ? 'BURST' : `${(drop / 1e3).toFixed(2)} kPa across`;
    }
  }
  const { running, effectiveSpeed } = fans[0];
  return '<div class="detail-section"><div class="detail-section-title">Exhaust Fan</div>' +
    `<div class="detail-row"><button id="pump-toggle-btn" style="background: ${running ? '#744' : '#264'}; color: #fff; border: none; padding: 6px 14px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;" title="${running ? 'Stop the fan (it coasts down, and the vacuum goes)' : 'Start the fan'}">${running ? 'STOP' : 'START'}</button>` +
    `<span class="detail-value">${(effectiveSpeed * 100).toFixed(0)}% speed</span></div>` +
    row('Drawing', `${Number(flow.toPrecision(3))} m³/s`, 'Up the stack, as outside air. With the fan stopped, whatever pressure or heat in the building still pushes through.') +
    row('Vacuum', `${least.toFixed(0)} Pa`, 'How far the building is below the air outside, at mid-height; the least of its rooms. While it is positive, leaks run inward. A hot building can still leak out near its roof, and one in a wind on the sides away from it: see Leakage.', least < 0) +
    row('Filters', filters, 'They catch 99% of the aerosol (iodine, caesium) and none of the noble gas. They burst at about 14 kPa across them.', burst) +
    '</div>';
}

export function updateComponentDetail(
  componentId: string | null,
  plantState: { components: Map<string, unknown>; connections: Connection[]; terrain?: Parameters<typeof terrainHeightAt>[0] },
  simState: SimulationState
): void {
  const panel = document.getElementById('component-detail');
  const content = document.getElementById('component-detail-content');

  if (!panel || !content) return;

  if (!componentId) {
    panel.classList.add('hidden');
    return;
  }

  const component = plantState.components.get(componentId) as Record<string, unknown> | undefined;
  if (!component) {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');

  // A slider in this panel is being dragged, or a field is being typed in:
  // rebuilding the DOM under it would end the drag or eat the keystrokes.
  // The refresh loop comes back in a quarter second.
  const active = document.activeElement as HTMLElement | null;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT') && panel.contains(active)) {
    return;
  }

  let html = '';

  // Get simulation linkage from component properties
  const simNodeId = component.simNodeId as string | undefined;
  const simPumpId = component.simPumpId as string | undefined;
  const simValveId = component.simValveId as string | undefined;

  // Get linked flow node if available
  // First check explicit simNodeId, then fall back to looking up by component ID
  // (user-created components use component ID as node ID)
  let flowNode = simNodeId ? simState.flowNodes.get(simNodeId) : undefined;
  if (!flowNode) {
    flowNode = simState.flowNodes.get(componentId);
  }
  // For heat exchangers, check for primary node
  if (!flowNode && component.type === 'heatExchanger') {
    flowNode = simState.flowNodes.get(`${componentId}-primary`);
  }
  // An in-line valve has no node of its own: its body was folded into the
  // neighbour on the open side of the seat (collapse-valves.ts), so the fluid
  // it is sitting in is that neighbour's. Say whose, rather than showing the
  // panel with the fluid section silently missing.
  let bodyHostLabel: string | undefined;
  let bodyAtNozzle = false;
  if (!flowNode) {
    const valve = simState.components.valves.get(componentId)
      ?? simState.components.checkValves?.get(componentId);
    if (valve?.bodyNodeId) {
      flowNode = simState.flowNodes.get(valveBodyNodeId(valve));
      bodyHostLabel = flowNode?.label || valve.bodyNodeId;
      const line = valve.bodyAtNozzle
        ? simState.flowConnections.find(c => c.id === valve.connectedFlowPath) : undefined;
      if (flowNode && line) {
        flowNode = nodeAtNozzle(flowNode, line, componentId);
        bodyAtNozzle = true;
        bodyHostLabel += ', at the nozzle';
      }
    }
  }

  // ========== BASIC INFO ==========
  const label = component.label as string | undefined;
  if (label) {
    html += `<div class="detail-row"><span class="detail-label">Name:</span><span class="detail-value" style="color: #7f7; font-weight: bold;">${label}</span></div>`;
  }
  html += `<div class="detail-row"><span class="detail-label">ID:</span><span class="detail-value">${componentId}</span></div>`;
  html += `<div class="detail-row"><span class="detail-label">Type:</span><span class="detail-value">${component.type}</span></div>`;
  if (bodyHostLabel) {
    html += `<div class="detail-row"><span class="detail-label" ` +
      `title="${bodyAtNozzle
        ? `A valve is a restriction, not a volume. This one sits between a boiler tube and the outside, and neither can take on the body's small volume, so it is left out. The conditions below are those of the steam or water standing where the valve's line leaves the tube. The seat still carries the valve's resistance, and the body's wall still has its own temperature and burst pressure.`
        : `A valve is a restriction, not a volume. This one sits in line, so its body holds no fluid of its own: the body's volume was added to the neighbour on the open side of its seat, and the conditions below are that neighbour's. Nothing is lost - the seat still carries the valve's resistance, and the body's wall still has its own burst pressure.`}">` +
      `Body fluid in:</span><span class="detail-value">${bodyHostLabel}</span></div>`;
  }
  // The equipment design this part was built to, when it came from one (a
  // supply-yard line). Named, not just an id, so the panel matches the button.
  const designId = component.design as string | undefined;
  if (designId) {
    html += `<div class="detail-row"><span class="detail-label" ` +
      `title="The equipment design this part was built to. It came out of the ` +
      `supply yard already built, so its rating is fixed.">Design:</span>` +
      `<span class="detail-value">` +
      `${stockLineDisplayName(component.type as never, designId)}</span></div>`;
  }

  // Position and elevation
  const pos = component.position as { x: number; y: number } | undefined;
  if (pos) {
    html += `<div class="detail-row"><span class="detail-label">Position:</span><span class="detail-value">(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}) m</span></div>`;
  }
  const elevation = component.elevation as number | undefined;
  html += `<div class="detail-row"><span class="detail-label">Elevation:</span><span class="detail-value">${elevation !== undefined ? elevation.toFixed(1) : '0'} m</span></div>`;

  // Container (what this component is inside)
  const containedBy = component.containedBy as string | undefined;
  if (containedBy) {
    const container = plantState.components.get(containedBy) as Record<string, unknown> | undefined;
    const containerLabel = container?.label as string || containedBy;
    html += `<div class="detail-row"><span class="detail-label">Inside:</span><span class="detail-value" style="color: #aaf;">${containerLabel}</span></div>`;
  } else {
    html += `<div class="detail-row"><span class="detail-label">Inside:</span><span class="detail-value" style="color: #888;">Atmosphere</span></div>`;
  }

  // ========== GEOMETRY ==========
  let volume: number | undefined;
  switch (component.type) {
    case 'vessel': {
      const innerDiam = component.innerDiameter as number;
      const height = component.height as number;
      const pressureRating = component.pressureRating as number | undefined;
      html += `<div class="detail-row"><span class="detail-label">Diameter:</span><span class="detail-value">${innerDiam?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Height:</span><span class="detail-value">${height?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Wall:</span><span class="detail-value">${((component.wallThickness as number) * 1000)?.toFixed(0)} mm</span></div>`;
      if (pressureRating !== undefined) {
        html += `<div class="detail-row"><span class="detail-label">Pressure Rating:</span><span class="detail-value">${pressureRating} bar</span></div>`;
      }
      volume = Math.PI * (innerDiam / 2) ** 2 * height;
      break;
    }
    case 'pipe': {
      const diam = component.diameter as number;
      const length = component.length as number;
      const pressureRating = component.pressureRating as number | undefined;
      html += `<div class="detail-row"><span class="detail-label">Length:</span><span class="detail-value">${length?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Diameter:</span><span class="detail-value">${(diam * 1000)?.toFixed(0)} mm</span></div>`;
      if (pressureRating !== undefined) {
        html += `<div class="detail-row"><span class="detail-label">Pressure Rating:</span><span class="detail-value">${pressureRating} bar</span></div>`;
      }
      volume = Math.PI * (diam / 2) ** 2 * length;
      break;
    }
    case 'tank': {
      const width = component.width as number;
      const height = component.height as number;
      const pressureRating = component.pressureRating as number | undefined;
      html += `<div class="detail-row"><span class="detail-label">Size:</span><span class="detail-value">${width?.toFixed(1)} x ${height?.toFixed(1)} m</span></div>`;
      if (pressureRating !== undefined) {
        html += `<div class="detail-row"><span class="detail-label">Pressure Rating:</span><span class="detail-value">${pressureRating} bar</span></div>`;
      }
      // Assume cylindrical tank
      volume = Math.PI * (width / 2) ** 2 * height;
      break;
    }
    case 'heatExchanger': {
      html += `<div class="detail-row"><span class="detail-label">Size:</span><span class="detail-value">${(component.width as number)?.toFixed(1)} x ${(component.height as number)?.toFixed(1)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Tubes:</span><span class="detail-value">${component.tubeCount as number}</span></div>`;
      break;
    }
    case 'pump': {
      html += `<div class="detail-row"><span class="detail-label">Diameter:</span><span class="detail-value">${((component.diameter as number) * 1000)?.toFixed(0)} mm</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Rated Head:</span><span class="detail-value">${(component.ratedHead as number)?.toFixed(1)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Rated Flow:</span><span class="detail-value">${(component.ratedFlow as number)?.toFixed(0)} kg/s</span></div>`;
      const orientation = (component.orientation as string) || 'left-right';
      html += `<div class="detail-row"><span class="detail-label">Orientation:</span><span class="detail-value">${orientation}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label" title="Height of the motor above the pump's base. Standing water above it drowns the pump; a wave above it carries the pump away.">Motor height:</span><span class="detail-value">${pumpMotorElevation(component as { motorElevation?: number }).toFixed(1)} m</span></div>`;

      // Get pump simulation state
      const pumpState = simState.components.pumps.get(componentId);
      if (pumpState) {
        // ---- Controls: start/stop and the speed setpoint. In a career
        // level the order goes to the field crew (a walk of some seconds);
        // in the sandbox it is immediate. Both through pumpControlCallback.
        const pct = Math.round((pumpState.speed || 0) * 100);
        const duty = pumpState.pumpType === 'compressor' ? compressorDuty(simState, pumpState) : undefined;
        html += '<div class="detail-section">';
        html += '<div class="detail-section-title">Control</div>';
        html += pumpState.shaftTurbineId
          ? `<div class="detail-row" title="No motor and no switch of its own: it turns at the turbine's speed and takes its power off that shaft."><span class="detail-label">Driven by:</span><span class="detail-value">${(plantState.components.get(pumpState.shaftTurbineId) as { label?: string } | undefined)?.label ?? pumpState.shaftTurbineId}</span></div>`
          : `<div class="detail-row" style="gap: 8px; align-items: center;">` +
          `<button id="pump-toggle-btn" style="background: ${pumpState.running ? '#744' : '#264'}; color: #fff; border: none; padding: 6px 14px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;" ` +
          `title="${pumpState.running ? 'Stop the pump (it coasts down)' : 'Start the pump at its speed setpoint (it ramps up)'}">${pumpState.running ? 'STOP' : 'START'}</button>` +
          `<label style="display: flex; align-items: center; gap: 6px; flex: 1;" title="Speed setpoint, % of rated. Head scales with the square of speed, so 50% speed is a quarter of the head.">` +
          `Speed <input type="range" id="pump-speed-input" min="10" max="100" step="5" value="${Math.max(10, Math.min(100, pct))}" style="flex: 1;">` +
          `<span id="pump-speed-readout" style="min-width: 36px; text-align: right;">${pct}%</span></label></div>`;
        const openNotes: string[] = [];
        const into = pumpState.openInto;
        if (pumpState.openInlet) openNotes.push(into
          ? `suction open inside ${into} (no line): it draws whatever is there`
          : 'suction open to the air (no line): it draws air');
        if (pumpState.openOutlet) openNotes.push(into
          ? `discharge open inside ${into} (no line): it pumps back into it`
          : 'discharge open to the air (no line): it pours onto the ground under the pump');
        if (openNotes.length > 0) {
          html += `<div class="detail-row" style="color: #fc8; font-size: 10px;" title="A pump with an open nozzle (no line on it) never starts by itself. Connect a line to it, or start it here anyway.">&#9888; ${openNotes.join('; ')}</div>`;
        }
        if (pumpState.flooded) {
          html += `<div class="detail-row" style="color: #f77; font-size: 10px;" title="Water stands above the motor. The pump coasts down and cannot run until the water is gone.">&#9888; DROWNED - water above the motor (${pumpState.motorElevation.toFixed(1)} m)</div>`;
        }
        if (component.dischargeCheck) {
          html += `<div class="detail-row" style="color: #8899aa; font-size: 10px;" title="A non-return flap on the discharge: nothing runs back through the pump when it is stopped.">Discharge check valve fitted</div>`;
        }
        html += '</div>';

        html += '<div class="detail-section">';
        html += '<div class="detail-section-title">Operating Status</div>';
        html += `<div class="detail-row"><span class="detail-label">Status:</span><span class="detail-value" style="color: ${pumpState.running ? '#7f7' : '#f77'};">${pumpState.running ? 'RUNNING' : 'STOPPED'}</span></div>`;
        // Electrical model: the motor's supply (or what it needs)
        html += powerSupplyRows(componentId, plantState, simState);
        html += `<div class="detail-row"><span class="detail-label" title="Actual speed, % of rated (ramps toward the setpoint)">Speed:</span><span class="detail-value">${(pumpState.effectiveSpeed * 100).toFixed(1)}%${Math.abs(pumpState.effectiveSpeed - pumpState.speed) > 0.005 && pumpState.running ? ` <span style="color: #888; font-size: 9px;">(setpoint ${(pumpState.speed * 100).toFixed(0)}%)</span>` : ''}</span></div>`;
        html += `<div class="detail-row"><span class="detail-label" title="Head with the discharge shut, at this speed. Centrifugal: 1.25 x rated head x speed squared. Positive displacement: where its relief valve holds it">Shutoff head:</span><span class="detail-value">${(pumpShutoffFraction(pumpState) * pumpState.ratedHead).toFixed(1)} m</span></div>`;
        {
          const casing = simState.flowNodes.get(componentId);
          if (casing) {
            const dry = casing.fluid.phase === 'vapor';
            // The pot is mostly pipe: connections carry no inventory, so the
            // factory lumps each line's water into the node at its ends
            const casingOnly = Math.max(0.3, 0.004 * ((component.ratedFlow as number) || 100));
            html += `<div class="detail-row"><span class="detail-label" title="The pump's fluid pot. Lines carry no inventory of their own in this model, so the water in the connected piping is lumped into the pump's node - most of this volume is the pipe, not the casing (which is about ${casingOnly.toFixed(1)} m3 for this rated flow).">Pot volume:</span><span class="detail-value">${casing.volume.toFixed(1)} m³ <span style="color: #888; font-size: 9px;">(casing ~${casingOnly.toFixed(1)} + its lines)</span></span></div>`;
            html += `<div class="detail-row"><span class="detail-label" title="What the casing holds. A pump full of air develops next to no head and cannot draw water up to itself; it fills only if its suction floods it.">Casing:</span><span class="detail-value" style="color: ${dry && !duty ? '#f96' : '#8cf'};">${duty ? 'gas' : dry ? 'DRY (air)' : casing.fluid.phase === 'two-phase' ? `part air (${(100 * (1 - nodeLiquidLevelFraction(casing))).toFixed(0)}% gas)` : 'primed (liquid)'}</span></div>`;
          }
        }

        // Calculate and show pressure rise using actual fluid density
        if (duty) {
          const suction = simState.flowNodes.get(duty.discharge.fromNodeId)!, after = simState.flowNodes.get(duty.discharge.toNodeId)!;
          const row = (label: string, value: string, tip: string) =>
            html += `<div class="detail-row"><span class="detail-label" title="${tip}">${label}:</span><span class="detail-value">${value}</span></div>`;
          row('Pressure ratio', (1 + duty.dP / suction.fluid.pressure).toFixed(2), 'Discharge over suction pressure, from the compressor curve at the current volume flow and speed.');
          row('Pressure rise', `${(duty.dP / 1e5).toFixed(1)} bar`, 'Isentropic compression of the gas at the suction by the head the curve gives.');
          row('Shaft power', `${(duty.shaftPower / 1e6).toFixed(1)} MW`, 'Taken off the shaft. All of it ends up as heat in the gas.');
          row('Gas in / out', `${(suction.fluid.temperature - 273.15).toFixed(0)} / ${(after.fluid.temperature - 273.15).toFixed(0)} C`, 'Temperature in the casing and in the part the discharge line leads to.');
        } else if (pumpState.connectedFlowPath && pumpState.effectiveSpeed > 0) {
          const conn = simState.flowConnections.find(c => c.id === pumpState.connectedFlowPath);
          if (conn) {
            const flowIsForward = conn.massFlowRate >= 0;
            const upstreamId = flowIsForward ? conn.fromNodeId : conn.toNodeId;
            const upstreamNode = simState.flowNodes.get(upstreamId);
            const rho = upstreamNode ? upstreamNode.fluid.mass / upstreamNode.volume : 750;
            const dP_pump = pumpHeadPressure(pumpState, pumpDischargeFlow(pumpState, simState.flowConnections), rho);
            html += `<div class="detail-row"><span class="detail-label">Pressure Rise:</span><span class="detail-value" style="color: #8af;" title="From the pump curve at the current flow and speed">${dP_pump >= 0 ? '+' : ''}${(dP_pump/1e5).toFixed(2)} bar</span> <span style="color: #888; font-size: 9px;">(ρ=${rho.toFixed(0)} kg/m³)</span></div>`;
          }
        }

        html += `<div class="detail-row"><span class="detail-label">Efficiency:</span><span class="detail-value">${(pumpState.efficiency * 100).toFixed(1)}%</span></div>`;

        // Get current flow and fluid state from connected flow path
        if (pumpState.connectedFlowPath) {
          const conn = simState.flowConnections.find(c => c.id === pumpState.connectedFlowPath);
          if (conn) {
            const pumpFlow = pumpDischargeFlow(pumpState, simState.flowConnections);
            const lineCount = pumpDischargePaths(pumpState).length;
            html += `<div class="detail-row"><span class="detail-label" title="Total flow through the pump. With several discharge lines this is their sum, and it is what sets the head on the pump curve.">Current Flow:</span><span class="detail-value">${Math.abs(pumpFlow).toFixed(1)} kg/s${lineCount > 1 ? ` (${lineCount} lines)` : ''}</span></div>`;

            // Pump curve with the live operating point: head fraction vs
            // flow fraction at the current speed. Deadhead (left) is red
            // territory, rated point green, runout (right) blue.
            if (pumpState.ratedFlow > 0 && pumpState.effectiveSpeed > 0.01) {
              const s = pumpState.effectiveSpeed;
              const W = 200, H = 80, PAD = 6;
              const qMax = 2.4;
              const hMax = 1.4;
              const px = (q: number) => PAD + (q / qMax) * (W - 2 * PAD);
              const py = (h: number) => H - PAD - (h / hMax) * (H - 2 * PAD);
              const pts: string[] = [];
              for (let q = 0; q <= qMax + 1e-9; q += 0.08) {
                const h = pumpHeadFraction(pumpState, q * pumpState.ratedFlow);
                if (h < 0) break;
                pts.push(`${px(q).toFixed(1)},${py(h).toFixed(1)}`);
              }
              // A compressor's curve is in volume flow, not mass flow
              const qNow = duty ? duty.flowCoefficient * s : Math.abs(pumpFlow) / pumpState.ratedFlow;
              const hNow = Math.max(0, pumpHeadFraction(pumpState, qNow * pumpState.ratedFlow));
              const qNorm = qNow / s; // 1 = rated point at this speed
              const hue = qNorm <= 1
                ? 120 * Math.max(0, Math.min(1, qNorm))
                : 120 + 100 * Math.min(1, (qNorm - 1) / 1.24);
              html += `<div class="detail-row" style="display:block; margin-top:4px;">
                <svg width="${W}" height="${H}" style="background:#101418; border:1px solid #333; border-radius:3px;"
                     aria-label="Pump curve with operating point">
                  <line x1="${px(0)}" y1="${py(0)}" x2="${px(qMax)}" y2="${py(0)}" stroke="#444" stroke-width="1"/>
                  <line x1="${px(1)}" y1="${py(0)}" x2="${px(1)}" y2="${py(hMax)}" stroke="#2a3a2a" stroke-width="1" stroke-dasharray="3,3"/>
                  <polyline points="${pts.join(' ')}" fill="none" stroke="#88aaff" stroke-width="1.5"/>
                  <circle cx="${px(qNow).toFixed(1)}" cy="${py(hNow).toFixed(1)}" r="4" fill="hsl(${hue.toFixed(0)},85%,55%)" stroke="#fff" stroke-width="1"/>
                  <text x="${px(1)}" y="${H - 1}" fill="#666" font-size="8" text-anchor="middle">rated Q</text>
                  <text x="${PAD + 2}" y="${py(hMax) + 8}" fill="#666" font-size="8">head</text>
                </svg>
                <div style="font-size:9px; color:#888;" title="Where the pump is running on its curve: deadhead (no flow) shades red, near-rated is green, runout (max flow, no head) shades blue. The pump sprite's ring uses the same color.">Operating point: ${(qNorm * 100).toFixed(0)}% of rated flow at this speed</div>
              </div>`;
            }

            // Get fluid state from upstream node (suction side)
            const upstreamNode = simState.flowNodes.get(conn.fromNodeId);
            if (upstreamNode) {
              html += '</div>';
              html += '<div class="detail-section">';
              html += '<div class="detail-section-title">Fluid (Suction)</div>';
              html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(upstreamNode.fluid.temperature - 273).toFixed(0)} C</span></div>`;
              html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${(upstreamNode.fluid.pressure / 1e5).toFixed(2)} bar</span></div>`;
              const phaseDisplay = upstreamNode.fluid.phase === 'two-phase'
                ? `two-phase (${(upstreamNode.fluid.quality * 100).toFixed(1)}% quality)`
                : upstreamNode.fluid.phase;
              html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${phaseDisplay}</span></div>`;
            }
          }
        }
        html += '</div>';
      }
      break;
    }
    case 'valve': {
      html += `<div class="detail-row"><span class="detail-label">Diameter:</span><span class="detail-value">${((component.diameter as number) * 1000)?.toFixed(0)} mm</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Type:</span><span class="detail-value">${component.valveType as string}</span></div>`;
      break;
    }
    case 'turbine':
    case 'condenser': {
      html += `<div class="detail-row"><span class="detail-label">Size:</span><span class="detail-value">${(component.width as number)?.toFixed(1)} x ${(component.height as number)?.toFixed(1)} m</span></div>`;
      break;
    }
    case 'reactorVessel': {
      const innerDiam = component.innerDiameter as number;
      const height = component.height as number;
      const wallThickness = component.wallThickness as number;
      const pressureRating = component.pressureRating as number | undefined;
      // barrelDiameter is center-line diameter (to middle of barrel wall)
      const barrelCenterDiam = component.barrelDiameter as number;
      const barrelThickness = component.barrelThickness as number;
      const barrelOuterDiam = barrelCenterDiam + barrelThickness / 2;
      const barrelInnerDiam = barrelCenterDiam - barrelThickness / 2;
      const barrelTopGap = component.barrelTopGap as number;
      const barrelBottomGap = component.barrelBottomGap as number;

      // Get volumes - new architecture uses coreBarrelId, legacy uses insideBarrelId/outsideBarrelId
      const coreBarrelId = component.coreBarrelId as string | undefined;
      const legacyInsideId = component.insideBarrelId as string | undefined;
      const legacyOutsideId = component.outsideBarrelId as string | undefined;

      let coreVolume = 0;
      let downcomerVolume = 0;

      if (coreBarrelId) {
        // New architecture: core barrel is separate component, vessel is downcomer
        // Try simulation nodes first (runtime), fall back to plant component volumes (construction mode)
        const coreBarrelNode = simState?.flowNodes.get(coreBarrelId);
        const vesselNode = simState?.flowNodes.get(componentId);
        if (coreBarrelNode && vesselNode) {
          coreVolume = coreBarrelNode.volume ?? 0;
          downcomerVolume = vesselNode.volume ?? 0;
        } else {
          // Construction mode: read from plant component's stored volumes
          const coreBarrelComp = plantState?.components.get(coreBarrelId) as Record<string, unknown> | undefined;
          coreVolume = (coreBarrelComp?.volume as number) ?? 0;
          downcomerVolume = (component.volume as number) ?? 0;
        }
      } else if (legacyInsideId && legacyOutsideId) {
        // Legacy architecture: insideBarrel is core, outsideBarrel is downcomer
        const insideBarrelComp = plantState.components.get(legacyInsideId) as Record<string, unknown> | undefined;
        const outsideBarrelComp = plantState.components.get(legacyOutsideId) as Record<string, unknown> | undefined;
        coreVolume = (insideBarrelComp?.volume as number) ?? 0;
        downcomerVolume = (outsideBarrelComp?.volume as number) ?? 0;
      }
      const totalVolume = coreVolume + downcomerVolume;

      html += `<div class="detail-row"><span class="detail-label">Vessel Inner Dia:</span><span class="detail-value">${innerDiam?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Vessel Height:</span><span class="detail-value">${height?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Wall Thickness:</span><span class="detail-value">${(wallThickness * 1000)?.toFixed(0)} mm</span></div>`;
      if (pressureRating !== undefined) {
        html += `<div class="detail-row"><span class="detail-label">Pressure Rating:</span><span class="detail-value">${pressureRating} bar</span></div>`;
      }
      html += `<div class="detail-row"><span class="detail-label">Barrel Outer Dia:</span><span class="detail-value">${barrelOuterDiam?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Barrel Inner Dia:</span><span class="detail-value">${barrelInnerDiam?.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Barrel Thickness:</span><span class="detail-value">${(barrelThickness * 1000)?.toFixed(0)} mm</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Barrel Gaps:</span><span class="detail-value">top: ${barrelTopGap?.toFixed(2)}m, btm: ${barrelBottomGap?.toFixed(2)}m</span></div>`;
      const tubes = component.bottomPenetrations as number | undefined;
      html += `<div class="detail-row"><span class="detail-label" title="Tubes through the lower head. Molten core lying on their welds can push one out long before the head itself melts.">Bottom Penetrations:</span>` +
        `<span class="detail-value">${tubes ? `${tubes} of ${(((component.bottomPenetrationDiameter as number | undefined) ?? 0.038) * 1000).toFixed(0)} mm` : 'none'}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Core Volume:</span><span class="detail-value">${coreVolume.toFixed(2)} m³</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Downcomer Volume:</span><span class="detail-value">${downcomerVolume.toFixed(2)} m³</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Total Volume:</span><span class="detail-value">${totalVolume.toFixed(2)} m³</span></div>`;

      // Fuel design (from the installed core barrel; available in construction
      // mode before any simulation exists)
      {
        const barrel = coreBarrelId
          ? plantState.components.get(coreBarrelId) as Record<string, unknown> | undefined
          : undefined;
        const hasCore = !!barrel &&
          (!!barrel.actualFuelRodCount || barrel.fuelForm === 'pebbles' || !!barrel.thermalPower);
        if (hasCore && barrel) {
          html += '<div class="detail-section">';
          html += '<div class="detail-section-title">Fuel</div>';
          const ratedMW = barrel.thermalPower !== undefined ? (barrel.thermalPower as number) / 1e6 : undefined;
          if (ratedMW !== undefined) {
            html += `<div class="detail-row"><span class="detail-label">Rated Power:</span><span class="detail-value">${ratedMW.toFixed(0)} MWt</span></div>`;
          }
          if (barrel.fuelForm === 'pebbles') {
            html += `<div class="detail-row"><span class="detail-label">Fuel Form:</span><span class="detail-value">${(barrel.pebbleCount as number)?.toLocaleString()} TRISO pebbles (${barrel.kernelMaterial ?? 'UO2'} kernels)</span></div>`;
          } else {
            html += `<div class="detail-row"><span class="detail-label">Fuel Rods:</span><span class="detail-value">${(barrel.actualFuelRodCount as number)?.toLocaleString()}</span></div>`;
          }
          if (barrel.enrichment !== undefined) {
            html += `<div class="detail-row"><span class="detail-label">Enrichment:</span><span class="detail-value">${((barrel.enrichment as number) * 100).toFixed(1)}% U-235 ${barrel.fuelForm === 'pebbles' ? '' : barrel.fuelMaterial ?? ''}</span></div>`;
          }
          if (barrel.plutonium) {
            html += `<div class="detail-row"><span class="detail-label">Plutonium:</span><span class="detail-value">${((barrel.plutonium as number) * 100).toFixed(1)}% of metal</span></div>`;
          }
          if (barrel.activeFuelHeight !== undefined) {
            html += `<div class="detail-row"><span class="detail-label">Active Height:</span><span class="detail-value">${(barrel.activeFuelHeight as number).toFixed(2)} m</span></div>`;
          }
          if (barrel.controlRodCount !== undefined) {
            html += `<div class="detail-row"><span class="detail-label">Rod Banks:</span><span class="detail-value">${barrel.controlRodCount}</span></div>`;
          }
          // Live fuel temperature (simulation running)
          const fuelNode = simState?.thermalNodes && coreFuelState(simState.thermalNodes, coreBarrelId ?? '')
            ?.nodes.reduce((a, b) => b.temperature > a.temperature ? b : a);
          if (fuelNode) {
            const meltK = fuelNode.meltingPoint ?? fuelNode.maxTemperature;
            const tColor = fuelNode.temperature > meltK ? '#f55'
              : fuelNode.temperature > meltK - 500 ? '#fa4' : '#fc6';
            html += `<div class="detail-row"><span class="detail-label">Fuel Temp:</span><span class="detail-value" style="color: ${tColor};">${(fuelNode.temperature - 273.15).toFixed(0)} C</span></div>`;
            const meltFraction = (fuelNode as unknown as Record<string, unknown>).meltFraction as number | undefined;
            if (meltFraction !== undefined && meltFraction > 0) {
              html += `<div class="detail-row"><span class="detail-label">Fuel Melted:</span><span class="detail-value" style="color: #f55;">${(meltFraction * 100).toFixed(1)}%</span></div>`;
            }
          }
          html += '</div>';
        } else {
          html += `<div class="detail-row"><span class="detail-label">Fuel:</span><span class="detail-value" style="color: #f77;">No core installed</span></div>`;
        }
      }

      // Reactor power + neutronics (when this vessel hosts the linked core)
      {
        const rp = getReactorPowerState();
        const barrelId = component.coreBarrelId as string | undefined;
        if (rp.coreId && (rp.coreId === barrelId || rp.coreId === componentId)) {
          const pct = rp.nominalPower > 0 ? (rp.thermalPower / rp.nominalPower) * 100 : 0;
          html += '<div class="detail-section">';
          html += '<div class="detail-section-title">Reactor Power</div>';
          html += `<div class="detail-row"><span class="detail-label">Thermal Power:</span><span class="detail-value" style="color: #fc6;" title="Total heat deposited in the fuel: prompt fission power plus fission-product decay heat">${(rp.thermalPower / 1e6).toFixed(1)} MWt (${pct.toFixed(1)}%)</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Rated Power:</span><span class="detail-value" title="100% power for this core">${(rp.nominalPower / 1e6).toFixed(0)} MWt</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Fission Power:</span><span class="detail-value">${(rp.fissionPower / 1e6).toFixed(1)} MW</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Decay Heat:</span><span class="detail-value">${(rp.decayHeatPower / 1e6).toFixed(1)} MW</span></div>`;

          // Neutronics summary (full breakdown lives in the debug panel)
          const n = simState?.neutronics;
          if (n && n.coreId === rp.coreId) {
            html += `<div class="detail-row"><span class="detail-label">Reactivity:</span><span class="detail-value" title="Total reactivity; 0 pcm = critical. See the debug panel for the full breakdown.">${(n.reactivity * 1e5).toFixed(0)} pcm</span></div>`;
            html += `<div class="detail-row"><span class="detail-label">Rod Insertion:</span><span class="detail-value" title="0% = fully withdrawn, 100% = fully inserted">${((1 - n.controlRodPosition) * 100).toFixed(1)}%</span></div>`;
            if (n.scrammed) {
              html += `<div class="detail-row"><span class="detail-label">SCRAM:</span><span class="detail-value" style="color: #f55; font-weight: bold;">${n.scramReason || 'YES'}</span></div>`;
            }
          }
          html += '</div>';
        }
      }
      break;
    }
    case 'controller': {
      const controllerType = component.controllerType as string | undefined;
      if (controllerType === 'pid') {
        const pid = component.pid as {
          sensor: ControllerSignal;
          setpoint: number | ControllerSignal;
          actuator: { kind: string; targetId: string; min?: number; max?: number; rateLimit?: number };
          feedforward?: { kind: string; targetId: string };
          mode?: string;
          aggressiveness?: number;
          invert?: boolean;
        } | undefined;
        html += `<div class="detail-row"><span class="detail-label">Type:</span><span class="detail-value">Process Controller (auto-tuned PI)</span></div>`;
        if (pid) {
          const spUnits: Record<string, (sp: number) => string> = {
            'node-pressure': sp => `${(sp / 1e6).toFixed(2)} MPa`,
            'node-temperature': sp => `${sp.toFixed(1)} K`,
            'node-level': sp => `${sp.toFixed(2)} m`,
            'reactor-power': sp => `${(sp * 100).toFixed(0)}% nominal`,
            'connection-flow': sp => `${sp.toFixed(1)} kg/s`,
          };
          // A setpoint may be an EXPRESSION now (ratio stations, cascades), and
          // a measurement may be a composite - so units only apply when both
          // are plain, and otherwise the expression itself is the display.
          const leaf = primaryControllerSignal(pid.sensor);
          const spText = typeof pid.setpoint === 'number'
            ? (spUnits[leaf?.kind ?? ''] ?? ((sp: number) => `${sp}`))(pid.setpoint)
            : describeControllerSignal(pid.setpoint);
          html += `<div class="detail-row"><span class="detail-label">Mode:</span><span class="detail-value" style="color: ${pid.mode === 'manual' ? '#fa4' : '#7f7'};">${pid.mode === 'manual' ? 'Manual' : 'Auto'}</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Sensor:</span><span class="detail-value">${describeControllerSignal(pid.sensor)}</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Setpoint:</span><span class="detail-value">${spText}</span></div>`;
          html += `<div class="detail-row"><span class="detail-label">Actuator:</span><span class="detail-value">${pid.actuator.kind}${pid.actuator.targetId ? ` @ ${pid.actuator.targetId}` : ''}</span></div>`;
          if (pid.feedforward) {
            html += `<div class="detail-row"><span class="detail-label">Feedforward:</span><span class="detail-value">${pid.feedforward.kind} @ ${pid.feedforward.targetId}</span></div>`;
          }
          if (pid.invert) {
            html += `<div class="detail-row"><span class="detail-label">Action:</span><span class="detail-value">Reverse-acting</span></div>`;
          }
          html += controllerModeControls(component.id as string, simState);
        } else {
          html += `<div class="detail-row"><span class="detail-label">Config:</span><span class="detail-value" style="color: #f77;">Missing</span></div>`;
        }
        break;
      }
      if (controllerType === 'trip') {
        html += tripLogicPanel(component.id as string, component.trip as TripLogicConfig, plantState, simState);
        break;
      }
      const connectedCoreId = component.connectedCoreId as string | undefined;
      const setpoints = component.setpoints as { highPower: number; lowPower: number; highFuelTemp: number; lowCoolantFlow: number };
      html += `<div class="detail-row"><span class="detail-label">Type:</span><span class="detail-value">SCRAM Controller</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Connected To:</span><span class="detail-value" style="color: ${connectedCoreId ? '#7f7' : '#f77'};">${connectedCoreId || 'None'}</span></div>`;
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Scram Setpoints</div>';
      html += `<div class="detail-row"><span class="detail-label">High Power:</span><span class="detail-value">${setpoints?.highPower ?? 125}%</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Low Power:</span><span class="detail-value">${setpoints?.lowPower ?? 12}%</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">High Fuel Temp:</span><span class="detail-value">${Math.round((setpoints?.highFuelTemp ?? 0.95) * 100)}%</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Low Coolant Flow:</span><span class="detail-value">${setpoints?.lowCoolantFlow ?? 10} kg/s</span></div>`;
      html += '</div>';
      break;
    }
    case 'recombiner': {
      const row = (label: string, title: string, value: string): string => `<div class="detail-row"><span class="detail-label" title="${title}">${label}:</span>` +
        `<span class="detail-value">${value}</span></div>`;
      const c = component as unknown as RecombinerComponent, r = recombinerReading(simState, c.id);
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Recombiners</div>';
      html += row('Units', 'How many stand here, and of what size.', `${c.units} ${RECOMBINER_SIZES[c.size].label.toLowerCase()}`);
      if (!r) {
        html += row('Room', 'They clear the gas of the building or vessel they stand in.', 'none: they are outdoors and do nothing') + '</div>';
        break;
      }
      const C = (K: number): string => `${(K - 273.15).toFixed(0)} °C`, perHour = (mol: number, M: number): string => (mol * M * 3600).toFixed(2);
      html += row('Hydrogen removed', 'By all of them together. Every kilogram takes 8 kg of oxygen with it and comes back as 9 kg of steam.', `${perHour(r.h2, GAS_PROPERTIES.H2.molecularWeight)} kg/h`);
      if (r.co > 0) html += row('CO removed', 'Carbon monoxide burnt to carbon dioxide on the same catalyst. It burns only once hydrogen has warmed the plates.', `${perHour(r.co, GAS_PROPERTIES.CO.molecularWeight)} kg/h`);
      html += row('Catalyst at', 'Temperature of the plates. Cold ones take some minutes to warm up. Past roughly 850 K (580 °C) they can light a room with enough hydrogen in it.', C(r.catalyst));
      html += row('Draught', 'Gas drawn up through them by the heat of the plates.', `${r.flow.toFixed(2)} m³/s`);
      html += row('Heat to room', 'What the burning gives off goes into the gas of the room.', `${(r.toGas / 1000).toFixed(1)} kW`);
      html += row('Room', 'The gas they draw on, and how hot it is.', `${r.roomId}, ${C(r.room)}`);
      html += '</div>';
      break;
    }
    case 'iceCondenser': {
      const bed = iceBedReading(simState, component.id as string, getConvectionHeatRates());
      if (!bed) break;
      const row = (label: string, title: string, value: string): string => `<div class="detail-row"><span class="detail-label" title="${title}">${label}:</span>` +
        `<span class="detail-value">${value}</span></div>`;
      const left = bed.left.reduce((a, m) => a + m, 0), C = (K: number): string => (K - 273.15).toFixed(1);
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Ice</div>';
      html += row('Ice left', 'All of the baskets together, and the share of what was loaded.', `${(left / 1000).toFixed(1)} t (${(100 * left / (bed.loaded * bed.left.length)).toFixed(1)}%)`);
      html += row('Melting', 'How fast ice is turning to water, which runs down to the plenum floor and out through the drains.', `${bed.melting.toFixed(1)} kg/s`);
      html += row('Heat taken', 'Heat the ice is taking out of the steam and air going past it, by melting and by warming up.', `${(bed.heat / 1e6).toFixed(2)} MW`);
      html += row('Ice at', 'Coldest and warmest of the ice below its surface. It melts at 0 °C.', `${C(bed.coldest)} to ${C(bed.warmest)} °C`);
      html += '</div><div class="detail-section">';
      html += '<div class="detail-section-title">By Level, Top First</div>';
      for (let k = bed.left.length - 1; k >= 0; k--) {
        const gas = simState.flowNodes.get(iceLevelNodeId(component.id as string, k))!.fluid.temperature;
        html += row(`Level ${k + 1}`, 'Ice left at this height, and the gas among the baskets there. Steam comes in at the bottom, so the bottom melts first.',
          `${(100 * bed.left[k] / bed.loaded).toFixed(1)}%, gas ${C(gas)} °C`);
      }
      html += '</div>';
      break;
    }
    case 'pool': {
      // A spent-fuel pool is read as ONE question - is there water over the
      // fuel - so the panel leads with that and then shows the numbers it is
      // derived from. Everything here comes from poolReadout(), which is the
      // same source the cut-away drawing on the grid uses; the picture and
      // the panel cannot drift apart.
      const pool = component as unknown as PoolComponent;
      const r = poolReadout(pool, simState, true), coverIn = poolCoverFallen(simState, pool.id);
      const state = poolStateLabel(r.state);
      const K = (k: number | null) => k === null ? '--' : `${(k - 273.15).toFixed(0)} °C`;

      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Derived from the numbers below: covered while water stands over the ` +
        `top of the active fuel, uncovering once the surface is inside the fuel band, ` +
        `and burning once the cladding's chemical power has passed the decay heat - ` +
        `the point at which the fire is the larger heat source and drives itself.">` +
        `Fuel:</span><span class="detail-value" style="color: ${state.color}; ` +
        `font-weight: bold;">${state.text}</span></div>`;

      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Stored Fuel</div>';
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="The hottest of the Zircaloy cladding. The rack is followed in sections ` +
        `one above the other: those out of the water are cooled only by the steam ` +
        `coming up from below, which gets hotter on the way, so the top goes first. ` +
        `From bottom to top now: ${(r.sectionsK ?? []).map(k => K(k)).join(', ')}.">` +
        `Rack (hottest clad):</span><span class="detail-value">${K(r.cladK)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Inside the hottest UO2 pellets, across the same rod conductance a reactor ` +
        `core uses. It runs a little above the cladding because the heat is made ` +
        `here.">Pellets:</span><span class="detail-value">${K(r.pelletK)}</span></div>`;
      if (pool.wallFaceK !== undefined) {
        html += `<div class="detail-row"><span class="detail-label" ` +
          `title="Inside face of the concrete walls over the fuel. Fuel standing out of the ` +
          `water radiates at them; they soak the heat up and radiate it back.">` +
          `Walls over the fuel:</span><span class="detail-value">${K(pool.wallFaceK)}</span></div>`;
      }
      if (pool.coverFaceK !== undefined) {
        html += `<div class="detail-row"><span class="detail-label" ` +
          `title="${coverIn ? 'The concrete slab that was over the pool lies in pieces on the racks. This is the side facing the fuel.' : 'Underside of the concrete slab over the pool. The steel holding it up is a little above it; when that is too hot the cover falls in.'}">` +
          `${coverIn ? 'Fallen cover' : 'Cover (underside)'}:</span><span class="detail-value">${K(pool.coverFaceK)}</span></div>`;
      }
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Decay heat of the stored assemblies. Constant in this model - the ` +
        `pool does not know how to shut itself off.">Decay power:</span>` +
        `<span class="detail-value">${(r.decayW / 1e6).toFixed(2)} MW</span></div>`;
      // Only once there is something to say: the reaction runs at some
      // immeasurably small rate at every temperature, and a row reading
      // "0.00 MW / 0.00 %" says less than no row at all. `reacting` is the
      // same question the flames ask (fire-fx), and 1e-5 is one unit of the
      // last digit this row prints.
      if (r.reacting || r.oxidizedFraction >= 1e-5) {
        const oxColor = r.oxidationW >= r.decayW ? '#ff5a3c' : '#ffa24a';
        html += `<div class="detail-row"><span class="detail-label" ` +
          `title="Chemical power the cladding released this step, reacting with steam ` +
          `and with air at once. Once it passes the decay power the fire drives ` +
          `itself.">Oxidation:</span><span class="detail-value" ` +
          `style="color: ${oxColor};">${(r.oxidationW / 1e6).toFixed(2)} MW</span></div>`;
        html += `<div class="detail-row"><span class="detail-label" ` +
          `title="Fraction of the cladding metal consumed. The hydrogen and the ` +
          `fission-product release both follow it.">Cladding consumed:</span>` +
          `<span class="detail-value" style="color: ${oxColor};">` +
          `${(r.oxidizedFraction * 100).toFixed(2)} %</span></div>`;
      }
      html += '</div>';

      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Water</div>';
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Depth the water would stand to with no steam bubbles in it: how much ` +
        `water is left. It is where the surface settles if the boiling stops.">Water:</span>` +
        `<span class="detail-value">${r.level.toFixed(2)} m of ${r.depth.toFixed(1)} m` +
        `</span></div>`;
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Where the surface is. Boiling swells the water into froth that stands ` +
        `higher than the water alone would. Froth cools the fuel it covers, but it also ` +
        `spills out of a hole that the water alone would not reach.">Surface:</span>` +
        `<span class="detail-value">${r.surface.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="Surface above the TOP of the active fuel. Negative means the racks are ` +
        `standing out of the water and the uncovered part is cooled by steam or air ` +
        `instead.">Over fuel:</span><span class="detail-value" ` +
        `style="color: ${r.overFuel >= 0 ? '#7f7' : '#f77'};">` +
        `${r.overFuel >= 0 ? '+' : ''}${r.overFuel.toFixed(2)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label" ` +
        `title="How much of the active fuel band stands in water or froth. The ` +
        `heat-transfer model splits the rack surface at exactly this line.">Fuel covered:</span>` +
        `<span class="detail-value">${(r.coveredFraction * 100).toFixed(0)} %</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Top of fuel:</span>` +
        `<span class="detail-value">${r.rackTop.toFixed(2)} m above the floor</span></div>`;
      html += '</div>';

      html += `<div class="detail-row"><span class="detail-label">Basin:</span>` +
        `<span class="detail-value">${(pool.side || 0).toFixed(1)} x ` +
        `${(pool.side || 0).toFixed(1)} x ${r.depth.toFixed(1)} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Assemblies:</span>` +
        `<span class="detail-value">${pool.assemblyCount ?? 0}</span></div>`;
      volume = (pool.side || 0) * (pool.side || 0) * r.depth;
      break;
    }
    case 'warehouse': {
      // What is left on the shelf - the same numbers the toolbar badges and
      // the yard drawing read, from the same place.
      const stock = component.stock as PlantStock | undefined;
      if (!stock) {
        html += `<div class="detail-row"><span class="detail-label">Stock:</span>` +
          `<span class="detail-value" style="color: #f77;">missing</span></div>`;
        break;
      }
      html += `<div class="detail-row"><span class="detail-label">Pipe:</span>` +
        `<span class="detail-value" style="color: ${stock.pipeMeters > 0 ? '#7f7' : '#f77'};">` +
        `${formatMetres(stock.pipeMeters)} m</span></div>`;
      if (stock.pipeSpec) {
        html += `<div class="detail-row"><span class="detail-label" ` +
          `title="The one line size this yard's pipe is. The connection dialog ` +
          `shows it fixed; only the route and length are yours.">Line size:</span>` +
          `<span class="detail-value">${pipeSpecDisplayName(stock.pipeSpec)}</span></div>`;
      }
      const items = stockedLines(stock);
      for (const line of items) {
        const name = stockLineDisplayName(line.type, line.design, line.count !== 1);
        html += `<div class="detail-row"><span class="detail-label">` +
          `${name.charAt(0).toUpperCase()}${name.slice(1)}:</span>` +
          `<span class="detail-value">${line.count}</span></div>`;
      }
      if (items.length === 0) {
        html += `<div class="detail-row"><span class="detail-label">Equipment:</span>` +
          `<span class="detail-value" style="color: #f77;">none left</span></div>`;
      }
      break;
    }

    case 'switchyard': {
      const connectedGenId = component.connectedGeneratorId as string | undefined;
      const transmissionVoltage = component.transmissionVoltage as number;
      const offsiteLines = component.offsiteLines as number;
      const transformerRating = component.transformerRating as number;
      const reliabilityClass = component.reliabilityClass as string;

      html += `<div class="detail-row"><span class="detail-label">Transmission:</span><span class="detail-value">${transmissionVoltage} kV</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Offsite Lines:</span><span class="detail-value">${offsiteLines}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Transformer:</span><span class="detail-value">${transformerRating} MW</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Reliability:</span><span class="detail-value">${reliabilityClass}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Generator:</span><span class="detail-value" style="color: ${connectedGenId ? '#7f7' : '#f77'};">${connectedGenId || 'None'}</span></div>`;

      // Show MW to grid if connected to a generator. With the electrical
      // model on, it is that generator's export (nothing while islanded or
      // tripped); without it, the turbines' gross output
      if (connectedGenId && plantState) {
        const generator = plantState.components.get(connectedGenId) as Record<string, unknown> | undefined;
        if (generator && generator.type === 'turbine-generator') {
          const genEl = simState.electrical?.elements[connectedGenId];
          const mwToGrid = genEl ? (genEl.exportW ?? 0) / 1e6 : getTurbineCondenserState().turbinePower / 1e6;
          html += `<div class="detail-row"><span class="detail-label">MW to Grid:</span><span class="detail-value" style="color: ${mwToGrid > 0 ? '#4f4' : '#888'};">${mwToGrid.toFixed(1)} MW</span></div>`;
        }
      }
      break;
    }
  }

  if (component.type === 'building') html += leakSection(componentId, simState) + exhaustSection(componentId, simState);

  // Electrical model: what this is fed from and whether it has power, or
  // (for the network's own pieces) its state and the operator's buttons
  // (A pump with a running state shows its supply in its own Operating Status.)
  html += electricalDetailHtml(componentId, plantState, simState, {
    supplyShownAbove: component.type === 'pump' && simState.components.pumps.has(componentId),
  });

  // Volume - prefer simulation node volume, fall back to calculated
  // (Skip for reactor vessels since volumes are shown in geometry section)
  if (component.type !== 'reactorVessel') {
    const nodeVolume = flowNode?.volume;
    const displayVolume = nodeVolume ?? volume;
    if (displayVolume !== undefined) {
      html += `<div class="detail-row"><span class="detail-label">Volume:</span><span class="detail-value">${displayVolume.toFixed(2)} m³</span></div>`;
    }
  }

  // ========== CURRENT FLUID CONDITIONS (from simulation) ==========
  // Helper to determine if a component has distinct liquid/vapor spaces
  const hasSeparatePhases = (type: string): boolean => {
    return type === 'tank' || type === 'vessel' || type === 'heatExchanger';
  };

  // Reactor vessel shows two fluid sections (core region and downcomer)
  if (component.type === 'reactorVessel') {
    // New architecture: coreBarrelId points to core, vessel itself is downcomer
    // Legacy: insideBarrelId is core, outsideBarrelId is downcomer
    const coreBarrelId = component.coreBarrelId as string | undefined;
    const legacyInsideId = component.insideBarrelId as string | undefined;
    const legacyOutsideId = component.outsideBarrelId as string | undefined;

    let coreNode: typeof flowNode | undefined;
    let downcomerNode: typeof flowNode | undefined;

    if (coreBarrelId) {
      // New architecture
      coreNode = simState.flowNodes.get(coreBarrelId);
      downcomerNode = simState.flowNodes.get(componentId);
    } else if (legacyInsideId && legacyOutsideId) {
      // Legacy architecture
      coreNode = simState.flowNodes.get(legacyInsideId);
      downcomerNode = simState.flowNodes.get(legacyOutsideId);
    }

    if (coreNode) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Core Region</div>';
      html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(coreNode.fluid.temperature - 273).toFixed(0)} C</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${(coreNode.fluid.pressure / 1e5).toFixed(2)} bar${designPressureNote(coreNode, component.pressureRating as number | undefined, simState)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${coreNode.fluid.phase}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Mass:</span><span class="detail-value">${coreNode.fluid.mass.toFixed(0)} kg</span></div>`;
      if (coreNode.fluid.phase === 'two-phase') {
        html += `<div class="detail-row"><span class="detail-label">Quality:</span><span class="detail-value">${(coreNode.fluid.quality * 100).toFixed(1)}%</span></div>`;
      }
      html += '</div>';
    }

    if (downcomerNode) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Downcomer</div>';
      html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(downcomerNode.fluid.temperature - 273).toFixed(0)} C</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${(downcomerNode.fluid.pressure / 1e5).toFixed(2)} bar${designPressureNote(downcomerNode, component.pressureRating as number | undefined, simState)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${downcomerNode.fluid.phase}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Mass:</span><span class="detail-value">${downcomerNode.fluid.mass.toFixed(0)} kg</span></div>`;
      if (downcomerNode.fluid.phase === 'two-phase') {
        html += `<div class="detail-row"><span class="detail-label">Quality:</span><span class="detail-value">${(downcomerNode.fluid.quality * 100).toFixed(1)}%</span></div>`;
      }
      html += '</div>';
    }

    // If no simulation nodes found, show a note
    if (!coreNode && !downcomerNode) {
      html += '<div class="detail-section">';
      html += '<div style="font-size: 10px; color: #888; font-style: italic;">Run simulation to see fluid state</div>';
      html += '</div>';
    }
  } else if (component.type === 'heatExchanger') {
  // Heat exchanger shows two fluid sections (primary & secondary)
    // Find both simulation nodes (tube side and shell side)
    // Convention: simNodeId is tube side (primary), look for shell side
    const tubeNode = flowNode;
    // Find shell side node - it would be named with shell/secondary suffix
    let shellNode: typeof flowNode | undefined;
    for (const [nodeId, node] of simState.flowNodes) {
      if (nodeId.includes(componentId) && nodeId !== simNodeId &&
          (nodeId.includes('shell') || nodeId.includes('secondary'))) {
        shellNode = node;
        break;
      }
    }

    // One section per tube bundle: separate bundles are separate flow paths
    // and can be in completely different states (one boiling, one drained),
    // so showing only the first would hide half the exchanger.
    const bundleCount = hxBundleCount(component as { bundleCount?: number });
    const bundleNodes = bundleCount > 1
      ? hxTubeNodeIds(componentId, bundleCount).map(id => simState.flowNodes.get(id))
      : [tubeNode];
    bundleNodes.forEach((node, b) => {
      if (!node) return;
      const title = bundleCount > 1 ? `Primary (Tube Bundle ${b + 1})` : 'Primary (Tube Side)';
      html += '<div class="detail-section">';
      html += `<div class="detail-section-title">${title}</div>`;
      html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(node.fluid.temperature - 273).toFixed(0)} C</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${(node.fluid.pressure / 1e5).toFixed(2)} bar${designPressureNote(node, (component.tubePressureRating ?? component.pressureRating) as number | undefined, simState)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${node.fluid.phase}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Mass:</span><span class="detail-value">${node.fluid.mass.toFixed(0)} kg</span></div>`;
      // Moving-boundary boilers: where the phase boundaries currently sit
      const ev = node.otsg?.lastEval;
      if (ev) {
        const pct = ev.lengthFracs.map(f => (100 * f).toFixed(0));
        html += `<div class="detail-row"><span class="detail-label" title="Fraction of the tube length that is subcooled water / boiling / superheated steam">Sections:</span>` +
          `<span class="detail-value">${pct[0]}% / ${pct[1]}% / ${pct[2]}%</span></div>`;
        html += `<div class="detail-row"><span class="detail-label" title="Steam outlet temperature; superheat is the margin above saturation">Steam out:</span>` +
          `<span class="detail-value">${(ev.T3 - 273).toFixed(0)} C (+${Math.max(0, ev.T3 - ev.TSat).toFixed(0)} K SH)</span></div>`;
      }
      html += '</div>';
    });

    if (shellNode) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Secondary (Shell Side)</div>';
      html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(shellNode.fluid.temperature - 273).toFixed(0)} C</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${(shellNode.fluid.pressure / 1e5).toFixed(2)} bar${designPressureNote(shellNode, (component.shellPressureRating ?? component.pressureRating) as number | undefined, simState)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${shellNode.fluid.phase}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Mass:</span><span class="detail-value">${shellNode.fluid.mass.toFixed(0)} kg</span></div>`;
      // Show fill level only for two-phase shell side
      if (shellNode.fluid.phase === 'two-phase') {
        html += `<div class="detail-row"><span class="detail-label">Quality:</span><span class="detail-value">${(shellNode.fluid.quality * 100).toFixed(1)}%</span></div>`;
      }
      html += '</div>';
    }
  } else if (flowNode) {
    // Standard single-fluid component
    html += '<div class="detail-section">';
    html += '<div class="detail-section-title">Current Fluid State</div>';
    html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value">${(flowNode.fluid.temperature - 273).toFixed(0)} C</span></div>`;

    // Show pressure - if NCGs present, show both steam partial pressure and total pressure
    // NOTE: flowNode.fluid.pressure is TOTAL pressure (steam + NCG) from the constraint operator
    const totalPressure = flowNode.fluid.pressure;
    const ncgMoles = flowNode.fluid.ncg ? totalMoles(flowNode.fluid.ncg) : 0;
    if (ncgMoles > 0) {
      const ncgPressure = (ncgMoles * R_GAS * flowNode.fluid.temperature) / nodeGasVolume(flowNode);
      const steamPressure = Math.max(0, totalPressure - ncgPressure);
      html += `<div class="detail-row"><span class="detail-label">Total Pressure:</span><span class="detail-value" style="color: #ff7;">${formatPressure(totalPressure / 1e5)} bar${designPressureNote(flowNode, component.pressureRating as number | undefined, simState)}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Steam P:</span><span class="detail-value">${formatPressure(steamPressure / 1e5)} bar</span></div>`;
    } else {
      html += `<div class="detail-row"><span class="detail-label">Pressure:</span><span class="detail-value">${formatPressure(totalPressure / 1e5)} bar${designPressureNote(flowNode, component.pressureRating as number | undefined, simState)}</span></div>`;
    }

    html += `<div class="detail-row"><span class="detail-label">Phase:</span><span class="detail-value">${flowNode.fluid.phase}</span></div>`;
    html += `<div class="detail-row"><span class="detail-label">Mass:</span><span class="detail-value">${flowNode.fluid.mass.toFixed(0)} kg</span></div>`;

    // Calculate specific energy of steam only (subtract NCG energy contribution)
    let steamEnergy = flowNode.fluid.internalEnergy;
    if (ncgMoles > 0 && flowNode.fluid.ncg) {
      const ncgEnergy = mixtureEnergy(flowNode.fluid.ncg, flowNode.fluid.temperature);
      steamEnergy = Math.max(0, flowNode.fluid.internalEnergy - ncgEnergy);
    }
    const specificEnergy = flowNode.fluid.mass > 0 ? steamEnergy / flowNode.fluid.mass / 1000 : 0;
    html += `<div class="detail-row"><span class="detail-label">Spec. Energy:</span><span class="detail-value">${specificEnergy.toFixed(0)} kJ/kg</span></div>`;

    // Show fill level / quality only for two-phase in containers that can have separate phases
    if (flowNode.fluid.phase === 'two-phase' && hasSeparatePhases(component.type as string)) {
      html += `<div class="detail-row"><span class="detail-label">Quality:</span><span class="detail-value">${(flowNode.fluid.quality * 100).toFixed(1)}%</span></div>`;
    }

    // Show NCG (Non-Condensible Gas) information if present
    if (flowNode.fluid.ncg) {
      const ncgHtml = formatNcgPressures(flowNode.fluid.ncg, flowNode.fluid.temperature, nodeGasVolume(flowNode));
      if (ncgHtml) {
        html += ncgHtml;
      }
    }
    html += '</div>';
  }

  // ========== PUMP STATE ==========
  if (simPumpId) {
    const pump = simState.components.pumps.get(simPumpId);
    if (pump) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Pump Control</div>';
      html += `<div class="detail-row"><span class="detail-label">Running:</span><span class="detail-value" style="color: ${pump.running ? '#7f7' : '#f55'};">${pump.running ? 'Yes' : 'No'}</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Speed:</span><span class="detail-value">${(pump.speed * 100).toFixed(0)}%</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Effective:</span><span class="detail-value">${(pump.effectiveSpeed * 100).toFixed(0)}%</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Rated Head:</span><span class="detail-value">${pump.ratedHead} m</span></div>`;
      html += `<div class="detail-row"><span class="detail-label">Rated Flow:</span><span class="detail-value">${pump.ratedFlow} kg/s</span></div>`;

      // Calculate current pump pressure rise
      const flowPath = simState.flowConnections.find(c => c.id === pump.connectedFlowPath);
      if (flowPath && pump.effectiveSpeed > 0 && pump.pumpType !== 'compressor') {
        const flowIsForward = flowPath.massFlowRate >= 0;
        const upstreamId = flowIsForward ? flowPath.fromNodeId : flowPath.toNodeId;
        const upstreamNode = simState.flowNodes.get(upstreamId);
        const rho = upstreamNode ? upstreamNode.fluid.mass / upstreamNode.volume : 750;
        const dP_pump = pumpHeadPressure(pump, pumpDischargeFlow(pump, simState.flowConnections), rho);
        const currentHead = dP_pump / (rho * 9.81);
        html += `<div class="detail-row"><span class="detail-label">Current Head:</span><span class="detail-value" title="From the pump curve at the current flow and speed">${currentHead.toFixed(1)} m</span></div>`;
        html += `<div class="detail-row"><span class="detail-label">Pressure Rise:</span><span class="detail-value" style="color: #8af;">${dP_pump >= 0 ? '+' : ''}${(dP_pump/1e5).toFixed(2)} bar</span> <span style="color: #888; font-size: 9px;">(ρ=${rho.toFixed(0)} kg/m³)</span></div>`;
      }
      html += '</div>';
    }
  }

  // ========== VALVE STATE ==========
  if (simValveId) {
    const valve = simState.components.valves.get(simValveId);
    if (valve) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Valve Control</div>';
      const posColor = valve.position > 0.9 ? '#7f7' : valve.position < 0.1 ? '#f55' : '#fa0';
      html += `<div class="detail-row"><span class="detail-label">Position:</span><span class="detail-value" style="color: ${posColor};">${(valve.position * 100).toFixed(0)}% open</span></div>`;
      if (valve.seatArea !== undefined) {
        html += `<div class="detail-row"><span class="detail-label">Seat Bore:</span><span class="detail-value" title="Width of the opening through the valve when it is wide open. The pressure drop is taken here.">${(1000 * Math.sqrt(4 * valve.seatArea / Math.PI)).toFixed(0)} mm</span></div>`;
      }
      html += `<div class="detail-row"><span class="detail-label">Fail Position:</span><span class="detail-value">${(valve.failPosition * 100).toFixed(0)}%</span></div>`;
      if (valve.relief) {
        const reseat = valve.relief.setpoint * (1 - valve.relief.blowdown);
        const latchColor = valve.reliefOpen ? '#f55' : '#7f7';
        html += `<div class="detail-row"><span class="detail-label">Set Pressure:</span><span class="detail-value">${(valve.relief.setpoint / 1e5).toFixed(1)} bar</span></div>`;
        html += `<div class="detail-row"><span class="detail-label">Reseat At:</span><span class="detail-value">${(reseat / 1e5).toFixed(1)} bar</span></div>`;
        html += `<div class="detail-row"><span class="detail-label">Mode:</span><span class="detail-value">${valve.relief.controlMode}</span></div>`;
        html += `<div class="detail-row"><span class="detail-label">State:</span><span class="detail-value" style="color: ${latchColor};">${valve.reliefOpen ? 'LIFTED' : 'seated'}</span></div>`;
        html += `<div class="detail-row"><span class="detail-label">Lifts:</span><span class="detail-value">${(valve.liftCount ?? 0).toFixed(0)}</span></div>`;
      }
      html += '</div>';
    }
  }

  // ========== FUEL STATE (for reactor vessels) ==========
  const fuelTemp = component.fuelTemperature as number | undefined;
  if (fuelTemp !== undefined) {
    const fuelMelt = fuelMelting(component.fuelMaterial === 'metal' ? 'uranium-metal' : 'uo2').meltingPoint;
    const fuelTempC = fuelTemp - 273;
    const fuelRatio = fuelTemp / fuelMelt;
    let fuelColor = '#7f7';  // green
    if (fuelRatio > 0.9) fuelColor = '#f55';  // red
    else if (fuelRatio > 0.7) fuelColor = '#fa0';  // orange
    else if (fuelRatio > 0.5) fuelColor = '#ff0';  // yellow

    html += '<div class="detail-section">';
    html += '<div class="detail-section-title">Fuel</div>';
    html += `<div class="detail-row"><span class="detail-label">Temperature:</span><span class="detail-value" style="color: ${fuelColor};">${fuelTempC.toFixed(0)} C</span></div>`;
    html += `<div class="detail-row"><span class="detail-label">Margin:</span><span class="detail-value">${((1 - fuelRatio) * 100).toFixed(0)}% to melt</span></div>`;
    html += '</div>';
  }

  // ========== FLOW CONNECTIONS ==========
  // Find all flow connections involving this component's simulation node(s)
  const nodeIds = new Set<string>();
  if (simNodeId) nodeIds.add(simNodeId);
  // Also add component ID directly (user-created components use this)
  nodeIds.add(componentId);
  // For reactor vessels, include core barrel and vessel (new arch) or inside/outside barrel (legacy)
  if (component.type === 'reactorVessel') {
    const coreBarrelId = component.coreBarrelId as string | undefined;
    const legacyInsideId = component.insideBarrelId as string | undefined;
    const legacyOutsideId = component.outsideBarrelId as string | undefined;
    if (coreBarrelId) nodeIds.add(coreBarrelId);
    if (legacyInsideId) nodeIds.add(legacyInsideId);
    if (legacyOutsideId) nodeIds.add(legacyOutsideId);
  }
  // For HX, also check for primary/secondary/shell side nodes (only if simulation is running).
  // Sub-nodes are named "<componentId>-<suffix>"; a bare substring test would
  // cross-wire id families like "pump-1" / "fw-pump-1" and make the RCP list
  // the feedwater train's connections.
  if (simState.flowNodes) {
    for (const [nodeId] of simState.flowNodes) {
      if (nodeId.startsWith(componentId + '-')) {
        nodeIds.add(nodeId);
      }
    }
  }
  // Show simulation connections if running AND they match this component, otherwise show plant connections
  const componentElev = elevation ?? 0;
  // Absolute elevation of the component's base before there is a simulation
  // to ask: the ground under it plus its elevation above that ground (the
  // connection dialog's convention)
  const plantBase = terrainHeightAt(plantState.terrain, (component as { position: { x: number; y: number } }).position) + componentElev;

  // Check if any simulation connections involve this component's nodes
  const matchingSimConnections = simState.flowConnections?.filter(conn =>
    nodeIds.has(conn.fromNodeId) || nodeIds.has(conn.toNodeId)
  ) ?? [];

  const hasMatchingSimConnections = matchingSimConnections.length > 0;

  // Helper to get component label
  const getComponentLabel = (compId: string): string => {
    const comp = plantState.components.get(compId) as Record<string, unknown> | undefined;
    return (comp?.label as string) || compId;
  };

  if (hasMatchingSimConnections) {
    // Collect simulation flow connections, deduplicating internal connections
    const seenConnIds = new Set<string>();
    const flowConnections: Array<{
      conn: typeof simState.flowConnections[0];
      isInternal: boolean;
      isFrom: boolean;
    }> = [];

    for (const conn of matchingSimConnections) {
      const fromInSet = nodeIds.has(conn.fromNodeId);
      const toInSet = nodeIds.has(conn.toNodeId);

      if (fromInSet && toInSet) {
        if (!seenConnIds.has(conn.id)) {
          seenConnIds.add(conn.id);
          flowConnections.push({ conn, isInternal: true, isFrom: true });
        }
      } else if (fromInSet) {
        if (!seenConnIds.has(conn.id)) {
          seenConnIds.add(conn.id);
          flowConnections.push({ conn, isInternal: false, isFrom: true });
        }
      } else if (toInSet) {
        if (!seenConnIds.has(conn.id)) {
          seenConnIds.add(conn.id);
          flowConnections.push({ conn, isInternal: false, isFrom: false });
        }
      }
    }

    if (flowConnections.length > 0) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Flow Connections</div>';

      // A building's leaks and blowout panels come with the building
      const mm2 = (a: number) => `${Number((a * 1e6).toPrecision(3)).toLocaleString()} mm²`;
      const openingBadge = (conn: typeof simState.flowConnections[0]) => {
        const a = conn.leak && leakArea(conn.leak);
        const [name, why] = a
          ? ['LEAKS', `All the gaps in this building's ${conn.leak!.face ? 'walls or roof on that side of the wind' : 'walls and roof together'}: ${mm2(a.asBuilt)} as built, ${mm2(a.seals)} from seals ruined by heat, ${mm2(a.tears)} torn open by pressure. Edit the building's sealing to change it.`]
          : conn.exhaust
          ? ['EXHAUST FAN', 'The duct to the exhaust fan and up the stack. A damper stops anything coming back down it.']
          : ['BLOWOUT PANEL', 'Shut until the pressure across it reaches its setting, then open for good. Set on the building.'];
        return `<span style="float: right; color: #fff; background: #567; font-size: 9px; font-weight: bold; padding: 1px 5px; border-radius: 2px;" title="${why}">${name}${conn.leak?.face ? ` (${conn.leak.face})` : ''}</span>`;
      };

      // A break is a flow path the simulation opened, not one the design
      // has, so it gets a marker instead of the Edit / Del buttons
      const breakBadge = `<span style="float: right; color: #fff; background: #a33; font-size: 9px; font-weight: bold; padding: 1px 5px; border-radius: 2px;" title="A break in this component's pressure boundary - a rupture, or a scripted tear - open to whatever surrounds it (the open air if nothing does). It belongs to the running simulation, not the design, so it cannot be edited or deleted here; the Scripted Break section below moves or enlarges it.">BREAK</span>`;
      const connButtons = (conn: typeof simState.flowConnections[0]) =>
        `<button class="delete-connection-btn" data-from="${conn.fromNodeId}" data-to="${conn.toNodeId}" style="float: right; font-size: 9px; padding: 1px 4px; background: #644; border: none; color: #aaa; cursor: pointer; border-radius: 2px; margin-left: 4px;">Del</button>` +
        `<button class="edit-connection-btn" data-conn-id="${conn.id}" style="float: right; font-size: 9px; padding: 1px 4px; background: #456; border: none; color: #aaa; cursor: pointer; border-radius: 2px;">Edit</button><br>`;
      // Where the connection meets this component: a height, or the span of
      // an opening that has one
      // an opening that has one. `rel` is measured from the bottom of that
      // end's flow node; the node's own elevation is already absolute (above
      // the map datum), so abs = node base + rel
      const elevLabel = (base: number | undefined, rel: number, opening: number | undefined) => {
        const h = opening ?? 0;
        const abs = (z: number) => base === undefined ? '' : ` (${(base + z).toFixed(1)}`;
        if (!(h > 0)) return `@ ${rel.toFixed(1)}m rel${base === undefined ? '' : `${abs(rel)}m abs)`}`;
        const lo = rel - h / 2, hi = rel + h / 2;
        return `@ ${lo.toFixed(1)}–${hi.toFixed(1)}m rel` +
          (base === undefined ? '' : `${abs(lo)}–${(base + hi).toFixed(1)}m abs)`);
      };

      for (const { conn, isInternal, isFrom } of flowConnections) {
        const fromNode = simState.flowNodes.get(conn.fromNodeId);
        const toNode = simState.flowNodes.get(conn.toNodeId);
        const fromName = fromNode?.label || conn.fromNodeId;
        const toName = toNode?.label || conn.toNodeId;
        const actualFlow = conn.massFlowRate;

        if (isInternal) {
          const arrowDir = actualFlow >= 0 ? '→' : '←';
          const connElev = conn.fromElevation ?? conn.toElevation;
          let elevStr = '';
          if (connElev !== undefined) {
            elevStr = conn.fromElevation !== undefined
              ? elevLabel(fromNode?.elevation, connElev, conn.fromOpeningHeight)
              : elevLabel(toNode?.elevation, connElev, conn.toOpeningHeight);
          }
          const upstreamNode = simState.flowNodes.get(actualFlow >= 0 ? conn.fromNodeId : conn.toNodeId);
          const flowPhase = upstreamNode?.fluid.phase || 'unknown';

          html += `<div style="font-size: 10px; margin: 4px 0; padding: 3px; background: ${conn.isBreakConnection ? 'rgba(255,90,90,0.12)' : 'rgba(150,150,255,0.1)'}; border-radius: 3px;">`;
          html += `<span style="color: #888;">Internal:</span> <span style="color: #9af;">${fromName} ${arrowDir} ${toName}</span>`;
          html += conn.isBreakConnection ? `${breakBadge}<br>` : conn.leak || conn.ventOf || conn.exhaust ? `${openingBadge(conn)}<br>` : connButtons(conn);
          html += `<span style="color: #888; margin-left: 12px;">${conn.leak ? Number(Math.abs(actualFlow).toPrecision(2)) : Math.abs(actualFlow).toFixed(1)} kg/s ${flowPhase}`;
          if (elevStr) html += `<br><span style="color: #6a8;" title="rel: height above the bottom of this end's flow node. abs: height above the map datum (sea level on a map with terrain) - the same number the nozzle's tooltip gives.">${elevStr}</span>`;
          html += `<br>Area: ${conn.leak ? mm2(conn.flowArea) : `${parseFloat(conn.flowArea.toFixed(4))} m²`}</span></div>`;
        } else {
          const otherName = isFrom ? toName : fromName;
          const flowingOut = (isFrom && actualFlow >= 0) || (!isFrom && actualFlow < 0);
          const arrowDir = flowingOut ? '→' : '←';
          const flowColor = flowingOut ? '#7af' : '#fa7';
          const relElev = isFrom ? conn.fromElevation : conn.toElevation;
          let elevStr = '';
          if (relElev !== undefined) {
            elevStr = elevLabel((isFrom ? fromNode : toNode)?.elevation, relElev,
              isFrom ? conn.fromOpeningHeight : conn.toOpeningHeight);
          }
          const upstreamNode = simState.flowNodes.get(actualFlow >= 0 ? conn.fromNodeId : conn.toNodeId);
          const flowPhase = upstreamNode?.fluid.phase || 'unknown';

          html += `<div style="font-size: 10px; margin: 4px 0; padding: 3px; background: ${conn.isBreakConnection ? 'rgba(255,90,90,0.12)' : 'rgba(255,255,255,0.05)'}; border-radius: 3px;">`;
          html += `<span style="color: ${flowColor};">${arrowDir}</span> ${otherName}`;
          html += conn.isBreakConnection ? `${breakBadge}<br>` : conn.leak || conn.ventOf || conn.exhaust ? `${openingBadge(conn)}<br>` : connButtons(conn);
          html += `<span style="color: #888; margin-left: 12px;">${conn.leak ? Number(Math.abs(actualFlow).toPrecision(2)) : Math.abs(actualFlow).toFixed(1)} kg/s ${flowPhase}`;
          if (elevStr) html += `<br><span style="color: #6a8;" title="rel: height above the bottom of this end's flow node. abs: height above the map datum (sea level on a map with terrain) - the same number the nozzle's tooltip gives.">${elevStr}</span>`;
          html += `<br>Area: ${conn.leak ? mm2(conn.flowArea) : `${parseFloat(conn.flowArea.toFixed(4))} m²`}</span></div>`;
        }
      }
      html += '</div>';
    }
  } else {
    // Show plant connections (no matching simulation connections)
    const plantConnections = plantState.connections.filter(pc =>
      pc.fromComponentId === componentId || pc.toComponentId === componentId ||
      nodeIds.has(pc.fromComponentId) || nodeIds.has(pc.toComponentId)
    );

    // Deduplicate connections - use full port IDs to allow multiple connections between same components
    const seenConnections = new Set<string>();
    const uniqueConnections: Array<{ conn: Connection; isInternal: boolean; isFrom: boolean }> = [];

    for (const conn of plantConnections) {
      // Use port IDs (not just component IDs) to uniquely identify each connection
      const connKey = [conn.fromPortId, conn.toPortId].sort().join('|');
      const fromInSet = nodeIds.has(conn.fromComponentId) || conn.fromComponentId === componentId;
      const toInSet = nodeIds.has(conn.toComponentId) || conn.toComponentId === componentId;

      if (fromInSet && toInSet) {
        if (!seenConnections.has(connKey)) {
          seenConnections.add(connKey);
          uniqueConnections.push({ conn, isInternal: true, isFrom: true });
        }
      } else if (fromInSet) {
        if (!seenConnections.has(connKey)) {
          seenConnections.add(connKey);
          uniqueConnections.push({ conn, isInternal: false, isFrom: true });
        }
      } else if (toInSet) {
        if (!seenConnections.has(connKey)) {
          seenConnections.add(connKey);
          uniqueConnections.push({ conn, isInternal: false, isFrom: false });
        }
      }
    }

    if (uniqueConnections.length > 0) {
      html += '<div class="detail-section">';
      html += '<div class="detail-section-title">Flow Connections</div>';

      for (const { conn, isInternal, isFrom } of uniqueConnections) {
        const fromName = getComponentLabel(conn.fromComponentId);
        const toName = getComponentLabel(conn.toComponentId);
        const flowArea = connectionFlowArea(conn,
          plantState.components.get(conn.fromComponentId) as PlantComponent | undefined,
          plantState.components.get(conn.toComponentId) as PlantComponent | undefined);

        if (isInternal) {
          const connElev = conn.fromElevation ?? conn.toElevation;
          let elevStr = '';
          if (connElev !== undefined) {
            elevStr = `@ ${connElev.toFixed(1)}m rel (${(plantBase + connElev).toFixed(1)}m abs)`;
          }

          html += `<div style="font-size: 10px; margin: 4px 0; padding: 3px; background: rgba(150,150,255,0.1); border-radius: 3px;">`;
          html += `<span style="color: #888;">Internal:</span> <span style="color: #9af;">${fromName} ↔ ${toName}</span>`;
          html += `<button class="delete-connection-btn" data-from="${conn.fromComponentId}" data-to="${conn.toComponentId}" style="float: right; font-size: 9px; padding: 1px 4px; background: #644; border: none; color: #aaa; cursor: pointer; border-radius: 2px; margin-left: 4px;">Del</button>`;
          html += `<button class="edit-plant-connection-btn" data-from="${conn.fromComponentId}" data-to="${conn.toComponentId}" style="float: right; font-size: 9px; padding: 1px 4px; background: #456; border: none; color: #aaa; cursor: pointer; border-radius: 2px;">Edit</button><br>`;
          html += `<span style="color: #888; margin-left: 12px;"><span style="color: #666; font-style: italic;">(no flow yet)</span>`;
          if (elevStr) html += `<br><span style="color: #6a8;" title="rel: height above the bottom of this end's flow node. abs: height above the map datum (sea level on a map with terrain) - the same number the nozzle's tooltip gives.">${elevStr}</span>`;
          html += `<br>Area: ${parseFloat(flowArea.toFixed(4))} m²</span></div>`;
        } else {
          const otherName = isFrom ? toName : fromName;
          const relElev = isFrom ? conn.fromElevation : conn.toElevation;
          let elevStr = '';
          if (relElev !== undefined) {
            elevStr = `@ ${relElev.toFixed(1)}m rel (${(plantBase + relElev).toFixed(1)}m abs)`;
          }

          html += `<div style="font-size: 10px; margin: 4px 0; padding: 3px; background: rgba(255,255,255,0.05); border-radius: 3px;">`;
          html += `<span style="color: #7af;">↔</span> ${otherName}`;
          html += `<button class="delete-connection-btn" data-from="${conn.fromComponentId}" data-to="${conn.toComponentId}" style="float: right; font-size: 9px; padding: 1px 4px; background: #644; border: none; color: #aaa; cursor: pointer; border-radius: 2px; margin-left: 4px;">Del</button>`;
          html += `<button class="edit-plant-connection-btn" data-from="${conn.fromComponentId}" data-to="${conn.toComponentId}" style="float: right; font-size: 9px; padding: 1px 4px; background: #456; border: none; color: #aaa; cursor: pointer; border-radius: 2px;">Edit</button><br>`;
          html += `<span style="color: #888; margin-left: 12px;"><span style="color: #666; font-style: italic;">(no flow yet)</span>`;
          if (elevStr) html += `<br><span style="color: #6a8;" title="rel: height above the bottom of this end's flow node. abs: height above the map datum (sea level on a map with terrain) - the same number the nozzle's tooltip gives.">${elevStr}</span>`;
          html += `<br>Area: ${parseFloat(flowArea.toFixed(4))} m²</span></div>`;
        }
      }
      html += '</div>';
    }
  }

  // Add click handlers for connection buttons after setting innerHTML
  const setupConnectionButtonHandlers = () => {
    // Edit buttons for simulation connections
    document.querySelectorAll('.edit-connection-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const connId = (btn as HTMLElement).dataset.connId;
        if (connId && connectionEditCallback) {
          connectionEditCallback(connId);
        }
      });
    });

    // Edit buttons for plant connections (before simulation)
    document.querySelectorAll('.edit-plant-connection-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fromId = (btn as HTMLElement).dataset.from;
        const toId = (btn as HTMLElement).dataset.to;
        if (fromId && toId && plantConnectionEditCallback) {
          plantConnectionEditCallback(fromId, toId);
        }
      });
    });

    // Delete buttons
    document.querySelectorAll('.delete-connection-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fromId = (btn as HTMLElement).dataset.from;
        const toId = (btn as HTMLElement).dataset.to;
        if (fromId && toId && connectionDeleteCallback) {
          connectionDeleteCallback(fromId, toId);
        }
      });
    });
  };

  // ========== HEAT TRANSFER CONNECTIONS ==========
  // Find convection connections involving this component's nodes
  const heatConnections: Array<{
    thermalNodeId: string;
    flowNodeId: string;
    heatRate?: number;
  }> = [];

  // Live rates come from the RK45 rate operator (the energyDiagnostics map is
  // only written by the obsolete Euler path)
  const liveHeatRates = getConvectionHeatRates();
  for (const conv of simState.convectionConnections) {
    if (nodeIds.has(conv.flowNodeId)) {
      const heatRate = liveHeatRates.get(conv.id) ?? simState.energyDiagnostics?.heatTransferRates.get(conv.id);
      heatConnections.push({
        thermalNodeId: conv.thermalNodeId,
        flowNodeId: conv.flowNodeId,
        heatRate
      });
    }
  }

  // Also check if this is a thermal node
  const thermalNode = simState.thermalNodes.get(componentId);
  if (thermalNode) {
    for (const conv of simState.convectionConnections) {
      if (conv.thermalNodeId === componentId) {
        const heatRate = liveHeatRates.get(conv.id) ?? simState.energyDiagnostics?.heatTransferRates.get(conv.id);
        heatConnections.push({
          thermalNodeId: conv.thermalNodeId,
          flowNodeId: conv.flowNodeId,
          heatRate
        });
      }
    }
  }

  if (heatConnections.length > 0) {
    html += '<div class="detail-section">';
    html += '<div class="detail-section-title">Heat Transfer</div>';

    for (const heat of heatConnections) {
      const thermal = simState.thermalNodes.get(heat.thermalNodeId);
      const flow = simState.flowNodes.get(heat.flowNodeId);
      const thermalName = thermal?.label || heat.thermalNodeId;
      const flowName = flow?.label || heat.flowNodeId;

      // Heat rate and direction
      const rate = heat.heatRate ?? 0;
      const rateStr = Math.abs(rate) >= 1e6
        ? `${(rate / 1e6).toFixed(2)} MW`
        : `${(rate / 1e3).toFixed(1)} kW`;
      const heatDir = rate >= 0 ? '→' : '←';
      const heatColor = rate >= 0 ? '#f80' : '#08f';

      html += `<div style="font-size: 10px; margin: 2px 0;">`;
      html += `<span style="color: ${heatColor};">${thermalName} ${heatDir} ${flowName}</span>: ${rateStr}`;
      html += `</div>`;
    }
    html += '</div>';
  }

  // ========== NO SIMULATION LINKAGE ==========
  if (!simNodeId && !simPumpId && !simValveId && heatConnections.length === 0 &&
      !simState.electrical?.elements[componentId] && !recombinerReading(simState, componentId) &&
      !simState.components.controllers?.has(componentId) && !simState.components.trips?.has(componentId)) {
    html += '<div class="detail-section">';
    html += '<div style="font-size: 10px; color: #888; font-style: italic;">No simulation linkage</div>';
    html += '</div>';
  }

  // ========== EDIT/DELETE BUTTONS ==========
  // A reactor vessel keeps its fuel on a separate core-barrel sub-component,
  // so its own Edit only reaches the vessel geometry. Offer a second button
  // that edits the core (fuel/enrichment/power/rods) when one is installed.
  const barrelId = (component as any).coreBarrelId as string | undefined;
  const barrel = barrelId ? plantState.components.get(barrelId) as any : undefined;
  const hasEditableCore = component.type === 'reactorVessel' && barrel &&
    (barrel.actualFuelRodCount || barrel.fuelForm === 'pebbles' || barrel.thermalPower);

  html += renderScriptedBreakSection(componentId, simState);

  const isBuilding = component.type === 'building';
  html += '<div class="detail-section" style="margin-top: 15px; padding-top: 10px; border-top: 1px solid #445;">';
  html += `<button id="edit-component-btn" style="background: #357; color: #fff; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; margin-right: 8px; font-size: 12px;">${component.type === 'reactorVessel' ? 'Edit Vessel' : 'Edit'}</button>`;
  if (hasEditableCore) {
    html += `<button id="edit-core-btn" style="background: #375; color: #fff; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; margin-right: 8px; font-size: 12px;">Edit Core</button>`;
  }
  // Buildings can only be moved via this button (dragging is locked so they're
  // not shoved around by accident). Offered on all components for convenience.
  html += `<button id="move-component-btn" style="background: #556; color: #fff; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; margin-right: 8px; font-size: 12px;">${isBuilding ? 'Move Building' : 'Move'}</button>`;
  html += `<button id="delete-component-btn" style="background: #744; color: #fff; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-size: 12px;">Delete</button>`;
  html += '</div>';

  content.innerHTML = html;

  // Electrical buttons (breaker open/close, diesel start/stop, trip reset, grid)
  if (electricalCommandCallback) wireElectricalButtons(content, componentId, electricalCommandCallback);

  // Set up button handlers
  const editBtn = document.getElementById('edit-component-btn');
  const editCoreBtn = document.getElementById('edit-core-btn');
  const moveBtn = document.getElementById('move-component-btn');
  const deleteBtn = document.getElementById('delete-component-btn');

  // Pump controls
  const pumpToggle = document.getElementById('pump-toggle-btn') as HTMLButtonElement | null;
  const pumpSpeed = document.getElementById('pump-speed-input') as HTMLInputElement | null;
  const pumpSpeedReadout = document.getElementById('pump-speed-readout');
  if (pumpToggle) {
    pumpToggle.addEventListener('click', () => {
      const [pump] = drivesOf(simState, componentId);
      pumpControlCallback?.(componentId, { running: !(pump?.running ?? false) });
    });
  }
  if (pumpSpeed) {
    pumpSpeed.addEventListener('input', () => {
      if (pumpSpeedReadout) pumpSpeedReadout.textContent = `${pumpSpeed.value}%`;
    });
    pumpSpeed.addEventListener('change', () => {
      pumpControlCallback?.(componentId, { speed: parseInt(pumpSpeed.value, 10) / 100 });
      pumpSpeed.blur();
    });
  }

  bindScriptedBreakSection(componentId, simState);

  // Controllers and trip logic
  content.querySelectorAll<HTMLElement>('[data-controller-order]').forEach(el => {
    const order = el.dataset.controllerOrder as ControllerOrder['what'];
    if (el instanceof HTMLInputElement) {
      el.addEventListener('change', () => {
        controllerOrderCallback?.(componentId, { what: order, output: parseInt(el.value, 10) / 100 });
        el.blur();
      });
    } else el.addEventListener('click', () => controllerOrderCallback?.(componentId, { what: order }));
  });

  if (moveBtn) {
    moveBtn.addEventListener('click', () => {
      if (componentMoveCallback) {
        componentMoveCallback(componentId);
      }
    });
  }

  if (editBtn) {
    editBtn.addEventListener('click', () => {
      // A core is laid out from the vessel it stands in
      const component = plantState.components.get(componentId) as { type: string; containedBy?: string } | undefined;
      const vessel = component?.type === 'coreBarrel' && component.containedBy;
      if (vessel) coreEditCallback?.(vessel);
      else if (componentEditCallback) {
        componentEditCallback(componentId);
      }
    });
  }

  if (editCoreBtn) {
    editCoreBtn.addEventListener('click', () => {
      if (coreEditCallback) {
        coreEditCallback(componentId);
      }
    });
  }

  if (deleteBtn) {
    deleteBtn.addEventListener('click', () => {
      if (componentDeleteCallback) {
        componentDeleteCallback(componentId);
      }
    });
  }

  // Set up connection button handlers
  setupConnectionButtonHandlers();
}

// ============================================================================
// Scripted break: tear a hole in any pressure boundary, now or at a set time
// ============================================================================

/**
 * What the panel asks for. `time` undefined means now; otherwise the break
 * is added to the plant's scenario (saved with the design) and fires when
 * the simulation reaches it. Either way it is the burst machinery's own
 * break (applyScriptedBurst), so it discharges, draws and grows exactly as a
 * pressure rupture of the same size and place would.
 */
export interface ScriptedBreakOrder {
  nodeId: string;
  /** Break area, m2 */
  area: number;
  /** Height of the break above the node's base, m */
  elevation: number;
  /** Vertical extent of the opening, m (0 = a hole) */
  openingHeight: number;
  time?: number;
}

/** The panel's unsent form, per component, so the quarter-second refresh keeps what was typed. */
interface BreakDraft {
  nodeId: string;
  areaCm2: string;
  elevation: string;
  openingHeight: string;
  when: 'now' | 'at';
  time: string;
  /** Node whose open break the fields were last filled from (see renderScriptedBreakSection). */
  seededFrom?: string;
}
const breakDrafts = new Map<string, BreakDraft>();
const breakSectionsOpen = new Set<string>();

let scriptedBreakCallback: ((componentId: string, order: ScriptedBreakOrder) => void) | null = null;
let scriptedBreakCancelCallback: ((componentId: string, eventIndex: number) => void) | null = null;

/** Set the callbacks for the Scripted Break section (apply/schedule, and cancel a scheduled one). */
export function setScriptedBreakCallbacks(
  apply: (componentId: string, order: ScriptedBreakOrder) => void,
  cancel: (componentId: string, eventIndex: number) => void,
): void {
  scriptedBreakCallback = apply;
  scriptedBreakCancelCallback = cancel;
}

function breakBoundaries(componentId: string, simState: SimulationState) {
  const out: Array<{
    nodeId: string; label: string; isBurst: boolean; fraction: number;
    elevation?: number; openingHeight?: number;
  }> = [];
  for (const bs of simState.burstStates?.values() ?? []) {
    if (bs.componentId !== componentId || bs.isLowerHead) continue;
    if (!simState.flowNodes.has(bs.nodeId)) continue;
    out.push({
      nodeId: bs.nodeId, label: bs.componentLabel, isBurst: bs.isBurst,
      fraction: bs.currentBreakFraction, elevation: bs.breakElevation,
      openingHeight: bs.breakOpeningHeight,
    });
  }
  return out;
}

/** Scheduled (not yet fired) scripted bursts on any of these nodes, with their index in the running scenario. */
function scheduledBreaks(nodeIds: string[], simState: SimulationState) {
  const sc = simState.scenario;
  const out: Array<{
    index: number; time: number; nodeId: string; area?: number; elevation?: number; openingHeight?: number;
  }> = [];
  if (!sc) return out;
  for (let i = sc.fired; i < sc.events.length; i++) {
    for (const a of sc.events[i].actions) {
      if (a.kind === 'burst' && nodeIds.includes(a.id)) {
        out.push({
          index: i, time: sc.events[i].time, nodeId: a.id, area: a.area,
          elevation: a.elevation, openingHeight: a.openingHeight,
        });
      }
    }
  }
  return out;
}

function renderScriptedBreakSection(componentId: string, simState: SimulationState): string {
  const boundaries = breakBoundaries(componentId, simState);
  if (boundaries.length === 0) return '';

  let draft = breakDrafts.get(componentId);
  if (!draft || !boundaries.some(b => b.nodeId === draft!.nodeId)) {
    const node = simState.flowNodes.get(boundaries[0].nodeId)!;
    draft = {
      nodeId: boundaries[0].nodeId,
      areaCm2: '10',
      elevation: ((node.height ?? 0) / 2).toFixed(1),
      openingHeight: '0',
      when: 'now',
      time: (Math.ceil(simState.time / 10) * 10 + 60).toFixed(0),
    };
    breakDrafts.set(componentId, draft);
  }
  const chosen = boundaries.find(b => b.nodeId === draft!.nodeId)!;
  const node = simState.flowNodes.get(chosen.nodeId)!;
  // An open break fills the fields with ITS size and place, once - a form
  // made before it opened would otherwise go on offering the defaults
  // ("tear height 0" beside a 10 m tear). After that, what is typed stays.
  if (chosen.isBurst && draft.seededFrom !== chosen.nodeId) {
    draft.areaCm2 = String(parseFloat((node.flowArea * chosen.fraction * 1e4).toPrecision(4)));
    if (chosen.elevation !== undefined) {
      draft.elevation = String(parseFloat((chosen.elevation - node.elevation).toFixed(2)));
    }
    draft.openingHeight = String(parseFloat((chosen.openingHeight ?? 0).toFixed(2)));
    draft.seededFrom = chosen.nodeId;
  }
  const inputStyle = 'width: 70px; background: #223; color: #ddd; border: 1px solid #445; border-radius: 3px; padding: 2px 4px;';

  let html = `<details id="break-section" class="detail-section"${breakSectionsOpen.has(componentId) ? ' open' : ''}>`;
  html += `<summary class="detail-section-title" style="cursor: pointer;" title="Tear a hole in this component's pressure boundary, now or at a set simulation time. It is the same break an overpressure rupture opens: it discharges into whatever contains the component (the open air if nothing does), and a tube break discharges into the shell around it.">Scripted Break</summary>`;

  if (boundaries.length > 1) {
    html += `<div class="detail-row"><span class="detail-label" title="Which pressure boundary breaks. A tube bundle breaks into the shell around it; a shell or vessel breaks into the room.">Boundary:</span>` +
      `<select id="break-node" style="background: #223; color: #ddd; border: 1px solid #445; border-radius: 3px;">` +
      boundaries.map(b => `<option value="${b.nodeId}"${b.nodeId === chosen.nodeId ? ' selected' : ''}>${b.label}</option>`).join('') +
      `</select></div>`;
  }
  if (chosen.isBurst) {
    const area = node.flowArea * chosen.fraction;
    const open = chosen.openingHeight ?? 0;
    const rel = chosen.elevation !== undefined ? chosen.elevation - node.elevation : undefined;
    const at = rel === undefined ? ''
      : open > 0 ? `, ${(rel - open / 2).toFixed(1)}–${(rel + open / 2).toFixed(1)} m up`
      : ` at ${rel.toFixed(1)} m`;
    html += `<div class="detail-row" style="color: #f96; font-size: 10px;" title="Breaking it again moves and resizes the existing hole (a hole never shrinks).">Already open: ${(area * 1e4).toFixed(1)} cm²${at}</div>`;
  }

  html += `<div class="detail-row"><span class="detail-label" title="Area of the hole. For scale: a 19 mm tube severed clean through leaks from both ends, about 4 cm²; a 30 cm pipe guillotined through, about 1400 cm².">Area (cm²):</span>` +
    `<input id="break-area" type="number" min="0" step="any" value="${draft.areaCm2}" style="${inputStyle}"></div>`;
  html += `<div class="detail-row" style="color: #8899aa; font-size: 10px;" id="break-area-note">${breakAreaNote(parseFloat(draft.areaCm2), node.flowArea)}</div>`;
  html += `<div class="detail-row"><span class="detail-label" title="Height of the hole above the bottom of this boundary - the CENTRE of the opening when it has a tear height. Low on a vessel, liquid pours out; high up, vapour or gas escapes. A tall tear is driven by the pressure difference averaged over its height, so it keeps draining until the level reaches its bottom.">Elevation (m):</span>` +
    `<input id="break-elevation" type="number" step="any" value="${draft.elevation}" style="${inputStyle}">` +
    `<span style="color: #8899aa; font-size: 10px; margin-left: 4px;">of ${(node.height ?? 0).toFixed(1)} m</span></div>`;
  html += `<div class="detail-row"><span class="detail-label" title="Vertical extent of the opening (a tear rather than a hole), centred on the elevation above. A tall tear draws a blend of whatever stands across it, so the leak crossfades from liquid to vapour as the level sweeps past. 0 = a hole at one height.">Tear height (m):</span>` +
    `<input id="break-opening" type="number" min="0" step="any" value="${draft.openingHeight}" style="${inputStyle}"></div>`;
  html += `<div class="detail-row" style="gap: 6px; align-items: center;">` +
    `<select id="break-when" style="background: #223; color: #ddd; border: 1px solid #445; border-radius: 3px;" title="Break now, or schedule it. A scheduled break is saved with the plant and fires when simulation time reaches it.">` +
    `<option value="now"${draft.when === 'now' ? ' selected' : ''}>Now</option>` +
    `<option value="at"${draft.when === 'at' ? ' selected' : ''}>At t =</option></select>` +
    `<input id="break-time" type="number" min="0" step="any" value="${draft.time}" style="${inputStyle}${draft.when === 'now' ? ' visibility: hidden;' : ''}" title="Simulation time the break fires at (s)">` +
    `<button id="break-apply-btn" style="background: #833; color: #fff; border: none; padding: 5px 12px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;">${draft.when === 'now' ? 'BREAK' : 'SCHEDULE'}</button></div>`;

  const scheduled = scheduledBreaks(boundaries.map(b => b.nodeId), simState);
  for (const s of scheduled) {
    const label = boundaries.find(b => b.nodeId === s.nodeId)?.label ?? s.nodeId;
    const size = s.area !== undefined ? `${(s.area * 1e4).toFixed(1)} cm²` : 'break';
    html += `<div class="detail-row" style="font-size: 10px; align-items: center;">` +
      `<span style="flex: 1;">t = ${s.time.toFixed(0)} s: ${size} in ${label} at ${(s.elevation ?? 0).toFixed(1)} m` +
      `${(s.openingHeight ?? 0) > 0 ? `, ${(s.openingHeight as number).toFixed(1)} m tall` : ''}</span>` +
      `<button class="break-cancel-btn" data-index="${s.index}" style="background: #445; color: #fff; border: none; padding: 1px 6px; border-radius: 3px; cursor: pointer;" title="Cancel this scheduled break (removes it from the plant's scenario)">&#10005;</button></div>`;
  }
  html += '</details>';
  return html;
}

function breakAreaNote(areaCm2: number, nodeFlowArea: number): string {
  if (!(areaCm2 > 0)) return 'Give a positive area.';
  const area = areaCm2 * 1e-4;
  const d = Math.sqrt(4 * area / Math.PI);
  return `a ${(d * 1000).toFixed(0)} mm round hole; ${(100 * area / nodeFlowArea).toPrecision(2)}% of this node's ${(nodeFlowArea * 1e4).toFixed(0)} cm² flow area`;
}

function bindScriptedBreakSection(componentId: string, simState: SimulationState): void {
  const section = document.getElementById('break-section') as HTMLDetailsElement | null;
  const draft = breakDrafts.get(componentId);
  if (!section || !draft) return;
  section.addEventListener('toggle', () => {
    if (section.open) breakSectionsOpen.add(componentId);
    else breakSectionsOpen.delete(componentId);
  });

  const field = (id: string) => document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
  const nodeSel = field('break-node');
  const area = field('break-area');
  const elev = field('break-elevation');
  const opening = field('break-opening');
  const when = field('break-when');
  const time = field('break-time');
  const apply = document.getElementById('break-apply-btn');
  const note = document.getElementById('break-area-note');

  nodeSel?.addEventListener('change', () => {
    draft.nodeId = nodeSel.value;
    const node = simState.flowNodes.get(draft.nodeId);
    if (node) draft.elevation = ((node.height ?? 0) / 2).toFixed(1);
    nodeSel.blur();   // lets the refresh redraw for the new boundary
  });
  area?.addEventListener('input', () => {
    draft.areaCm2 = area.value;
    const node = simState.flowNodes.get(draft.nodeId);
    if (note && node) note.textContent = breakAreaNote(parseFloat(area.value), node.flowArea);
  });
  elev?.addEventListener('input', () => { draft.elevation = elev.value; });
  opening?.addEventListener('input', () => { draft.openingHeight = opening.value; });
  time?.addEventListener('input', () => { draft.time = time.value; });
  when?.addEventListener('change', () => {
    draft.when = when.value === 'at' ? 'at' : 'now';
    if (time) (time as HTMLInputElement).style.visibility = draft.when === 'now' ? 'hidden' : 'visible';
    if (apply) apply.textContent = draft.when === 'now' ? 'BREAK' : 'SCHEDULE';
  });

  apply?.addEventListener('click', () => {
    const order: ScriptedBreakOrder = {
      nodeId: draft.nodeId,
      area: parseFloat(draft.areaCm2) * 1e-4,
      elevation: parseFloat(draft.elevation),
      openingHeight: parseFloat(draft.openingHeight || '0'),
      ...(draft.when === 'at' ? { time: parseFloat(draft.time) } : {}),
    };
    scriptedBreakCallback?.(componentId, order);
  });
  document.querySelectorAll<HTMLButtonElement>('#break-section .break-cancel-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      scriptedBreakCancelCallback?.(componentId, parseInt(btn.dataset.index ?? '-1', 10));
    });
  });
}

// Callbacks for edit/delete actions
let componentEditCallback: ((componentId: string) => void) | null = null;
let pumpControlCallback: ((componentId: string, order: { running?: boolean; speed?: number }) => void) | null = null;

/** What the panel asks of a controller: `output` is the share of its range it is held at in manual. */
export interface ControllerOrder { what: 'auto' | 'manual' | 'output' | 'actuate'; output?: number }
let controllerOrderCallback: ((componentId: string, order: ControllerOrder) => void) | null = null;
export function setControllerOrderCallback(callback: (componentId: string, order: ControllerOrder) => void): void {
  controllerOrderCallback = callback;
}

const orderButton = (order: ControllerOrder['what'], text: string, title: string, color: string): string =>
  `<button data-controller-order="${order}" title="${title}" style="background: ${color}; color: #fff; border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;">${text}</button>`;

/** Hand or automatic, and where the hand holds it. The rods have their own controls. */
function controllerModeControls(id: string, sim: SimulationState): string {
  const ctl = sim.components.controllers?.get(id);
  if (!ctl || ctl.actuator.kind === 'control-rods') return '';
  const manual = ctl.mode === 'manual', lo = ctl.actuator.min ?? 0, hi = ctl.actuator.max ?? 1;
  const pct = Math.round(100 * ((ctl.manualOutput ?? ctl.lastOutput) - lo) / (hi - lo || 1));
  return `<div class="detail-row" style="gap: 8px; align-items: center;">` +
    (manual ? orderButton('auto', 'TO AUTO', 'Let the controller take over from where the output is now', '#264') +
      `<label style="flex: 1; display: flex; gap: 6px; align-items: center; font-size: 11px;" title="What the controller holds its actuator at, as a share of its range">Output ` +
      `<input type="range" data-controller-order="output" min="0" max="100" value="${pct}" style="flex: 1;">${pct}%</label>`
      : orderButton('manual', 'TO MANUAL', 'Take it by hand: the output stays where it is until you move it', '#744')) + '</div>';
}

/** Trip logic: how it stands, each condition as it reads now, and what it does. */
function tripLogicPanel(id: string, design: TripLogicConfig, plant: Parameters<typeof updateComponentDetail>[1], sim: SimulationState): string {
  const t = sim.components.trips?.get(id), logic = t ?? design;
  const label = (i: string): string => (plant.components.get(i) as { label?: string } | undefined)?.label || sim.flowNodes?.get(i)?.label || i;
  const color = { good: '#7f7', warn: '#fa4', bad: '#f77' };
  const row = (name: string, title: string, value: string, c = '#ccc'): string =>
    `<div class="detail-row" title="${title}"><span class="detail-label" style="white-space: normal;">${name}</span><span class="detail-value" style="color: ${c}; white-space: normal;">${value}</span></div>`;
  let html = row('Type:', 'Starts safety systems by itself when its conditions are met', 'Trip Logic');
  if (t) {
    const s = tripStatus(t);
    html += row('Status:', 'Armed: watching. Tripped: it has acted, and its condition still stands. Inhibited: it watches and does nothing.', s.text, color[s.tone]);
    if (t.lastTrip) html += row('Last trip:', 'When it last acted, and why', `${t.lastTrip.time.toFixed(1)} s: ${t.lastTrip.cause}`);
  }
  if (logic.delay) html += row('Delay:', 'How long its conditions must hold without a break', `${logic.delay} s`);
  for (const permissive of [false, true]) {
    const which = logic.conditions.filter(c => !!c.permissive === permissive);
    if (!which.length) continue;
    html += `<div class="detail-section"><div class="detail-section-title">${permissive ? 'Only while all of' : 'Trips on any of'}</div>`;
    for (const c of which) {
      const r = t ? tripReading(sim, c, id) : undefined;
      html += row(describeTripCondition(c, label), 'The condition, and what is measured now: lit when it is met', r?.text ?? '', r?.met ? '#fa4' : '#8a8');
    }
    html += '</div>';
  }
  html += '<div class="detail-section"><div class="detail-section-title">Then</div>' +
    logic.actions.map(a => `<div class="detail-row"><span class="detail-value" style="text-align: left;">${a.kind === 'scram' ? 'Scram the reactor' : describeScenarioAction(a, label)}</span></div>`).join('') + '</div>';
  if (t) {
    html += `<div class="detail-row" style="gap: 8px;">` +
      orderButton('actuate', 'ACTUATE', 'Do all of it now, by hand, whatever the conditions', '#744') +
      (t.mode === 'auto' ? orderButton('manual', 'INHIBIT', 'Keep it from acting by itself until you arm it again. What it has already started carries on.', '#553')
        : orderButton('auto', 'ARM', 'Let it act by itself again', '#264')) + '</div>';
  }
  return html;
}

// Electrical panel buttons -> the app (applied to the running plant as an input)
let electricalCommandCallback: ((componentId: string, cmd: ElectricalCommand) => void) | null = null;
export function setElectricalCommandCallback(callback: (componentId: string, cmd: ElectricalCommand) => void): void {
  electricalCommandCallback = callback;
}

/** Set callback for the pump START/STOP button and speed slider. */
export function setPumpControlCallback(
  callback: (componentId: string, order: { running?: boolean; speed?: number }) => void
): void {
  pumpControlCallback = callback;
}
let coreEditCallback: ((reactorVesselId: string) => void) | null = null;
let componentMoveCallback: ((componentId: string) => void) | null = null;
let componentDeleteCallback: ((componentId: string) => void) | null = null;
let connectionEditCallback: ((connectionId: string) => void) | null = null;
let plantConnectionEditCallback: ((fromId: string, toId: string) => void) | null = null;
let connectionDeleteCallback: ((fromId: string, toId: string) => void) | null = null;

/**
 * Set callback for when the Edit button is clicked
 */
export function setComponentEditCallback(callback: (componentId: string) => void): void {
  componentEditCallback = callback;
}

/**
 * Set callback for when the "Edit Core" button is clicked (reactor vessels
 * with an installed core barrel). Passes the reactor vessel id.
 */
export function setCoreEditCallback(callback: (reactorVesselId: string) => void): void {
  coreEditCallback = callback;
}

/**
 * Set callback for when the "Move"/"Move Building" button is clicked. Arms
 * the component for a deliberate drag-move (the only way to move a building).
 */
export function setComponentMoveCallback(callback: (componentId: string) => void): void {
  componentMoveCallback = callback;
}

/**
 * Set callback for when the Delete button is clicked
 */
export function setComponentDeleteCallback(callback: (componentId: string) => void): void {
  componentDeleteCallback = callback;
}

/**
 * Set callback for when a connection Edit button is clicked (simulation running)
 */
export function setConnectionEditCallback(callback: (connectionId: string) => void): void {
  connectionEditCallback = callback;
}

/**
 * Set callback for when a plant connection Edit button is clicked (before simulation)
 */
export function setPlantConnectionEditCallback(callback: (fromId: string, toId: string) => void): void {
  plantConnectionEditCallback = callback;
}

/**
 * Set callback for when a connection Delete button is clicked
 */
export function setConnectionDeleteCallback(callback: (fromId: string, toId: string) => void): void {
  connectionDeleteCallback = callback;
}
