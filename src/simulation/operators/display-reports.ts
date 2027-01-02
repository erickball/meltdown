/**
 * What the operators last worked out, published for the displays: how hard the
 * cladding is burning, the core's power, the turbine's output and so on.
 *
 * They are kept by node or connection id, and two plants share ids (every
 * preset's core is in `cb-1`), so when a different plant is put in place they
 * have to go with the old one. No physics depends on them from one step to the
 * next.
 */
import { clearRateOperatorReports } from './rate-operators';
import { updateTurbineCondenserState } from './turbine-condenser';
import { clearGraphiteOxidationDiagnostics } from './graphite-oxidation';
import { clearPebbleHeapDiagnostics } from './pebble-spill';

export function clearDisplayReports(): void {
  clearRateOperatorReports();
  updateTurbineCondenserState(0, 0);
  clearGraphiteOxidationDiagnostics();
  clearPebbleHeapDiagnostics();
}
