import type { JackHost } from './jack-host';
import type { PlantComponent } from '../types';
import {
  buildComponentCatalog,
  isKnownProperty,
  editablePropertyNames,
  catalogKeyForComponent,
} from './jack-catalog';
import {
  estimatePlantComponentCost,
  formatCost,
} from '../construction/cost-estimation';
import {
  execListStatePaths,
  execQueryHistory,
  execPlotHistory,
} from './jack-history';
import { requestCarConsent, notifyAutoFiled } from './jack-car-consent';
import { buildCarBundle, describeBundle, CAR_BUNDLE_BUDGET } from './jack-car-bundle';
import type { CarBundleSource, CarBundleSummary } from './jack-car-bundle';
import { serializePlantDesign, serializeSimulationState } from '../simulation/serialization';

const barFromPa = (pa: number) => Number((pa / 1e5).toFixed(3));
const cFromK = (k: number) => Number((k - 273.15).toFixed(2));

function resolveComponent(host: JackHost, ref: string): PlantComponent | null {
  const comps = host.plantState.components;
  if (comps.has(ref)) return comps.get(ref)!;
  const lower = ref.toLowerCase();
  for (const c of comps.values()) {
    if (c.id.toLowerCase() === lower) return c;
  }
  for (const c of comps.values()) {
    if (c.label && c.label.toLowerCase() === lower) return c;
  }
  return null;
}

function componentDetails(host: JackHost, comp: PlantComponent): unknown {
  // Full stored state minus internal cruft; units here are raw SI (this is
  // the live model, not dialog input).
  const raw: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(comp)) {
    if (k === 'ports' || typeof v === 'function') continue;
    raw[k] = v;
  }
  const ports = comp.ports.map((p) => ({
    id: p.id,
    direction: p.direction,
    connected: !!p.connectedTo,
  }));
  const connections = host.plantState.connections
    .filter(
      (c) => c.fromComponentId === comp.id || c.toComponentId === comp.id
    )
    .map((c) => `${c.fromPortId} -> ${c.toPortId}`);
  const est = estimatePlantComponentCost(comp as unknown as Record<string, unknown>);
  return {
    ...raw,
    unitsNote: 'stored values are SI (Pa, K, m, W); edits use catalog units',
    ports,
    connections,
    insideBuildingFootprint:
      comp.type === 'building' ? undefined : findContainingBuilding(host, comp.position)?.id ?? null,
    estimatedCost: est ? formatCost(est.total) : undefined,
  };
}

/** Footprint half-extents of a building (position = footprint center). */
export function buildingFootprint(b: any): { halfW: number; halfD: number } {
  const halfW = b.shape === 'cylinder' ? (b.diameter || 40) / 2 : (b.width || 40) / 2;
  const halfD = b.shape === 'cylinder' ? (b.diameter || 40) / 2 : (b.length || 40) / 2;
  return { halfW, halfD };
}

/** Same containment test the move UI uses (main.ts findContainingBuilding). */
export function findContainingBuilding(
  host: JackHost,
  pos: { x: number; y: number }
): PlantComponent | null {
  for (const comp of host.plantState.components.values()) {
    if (comp.type !== 'building') continue;
    const { halfW, halfD } = buildingFootprint(comp);
    const dx = pos.x - comp.position.x;
    const dy = pos.y - comp.position.y;
    const inside =
      (comp as any).shape === 'cylinder'
        ? (dx * dx) / (halfW * halfW) + (dy * dy) / (halfD * halfD) <= 1
        : Math.abs(dx) <= halfW && Math.abs(dy) <= halfD;
    if (inside) return comp;
  }
  return null;
}

function autoPosition(host: JackHost): { x: number; y: number } {
  const comps = [...host.plantState.components.values()];
  if (comps.length === 0) return { x: 0, y: 0 };
  const selectedId = host.getSelectedComponentId();
  const anchor = selectedId ? host.plantState.components.get(selectedId) : undefined;
  const maxX = Math.max(...comps.map((c) => c.position.x));
  const y = anchor ? anchor.position.y : comps[comps.length - 1].position.y;
  return { x: maxX + 12, y };
}

function requireConstruction(host: JackHost): string | null {
  if (host.getMode() !== 'construction') {
    return 'Plant changes are only possible in construction mode. The user must switch to construction mode (Build) first.';
  }
  return null;
}

const err = (message: string) => ({ ok: false as const, error: message });

/**
 * Execute one of Jack's tools against the live plant. Returns a JSON-able
 * result object; { ok: false, error } marks a tool error for the model.
 * `record` appends a line to the recent-changes journal.
 */
export function executeJackTool(
  name: string,
  input: Record<string, unknown>,
  host: JackHost,
  record: (description: string) => void
): unknown {
  switch (name) {
    case 'list_component_types':
      return buildComponentCatalog(
        Array.isArray(input.types) ? (input.types as string[]) : undefined
      );

    case 'get_component_details': {
      const comp = resolveComponent(host, String(input.component ?? ''));
      if (!comp) return err(`No component named "${input.component}"`);
      return componentDetails(host, comp);
    }

    case 'get_simulation_state': {
      const sim = host.getSimState();
      if (!sim) return err('No simulation has been run yet.');
      const wanted = Array.isArray(input.components)
        ? (input.components as string[])
        : null;
      if (wanted && wanted.length > 0) {
        const out: Record<string, unknown> = {};
        for (const ref of wanted) {
          const comp = resolveComponent(host, ref);
          if (!comp) {
            out[ref] = { error: 'not found' };
            continue;
          }
          const nodeId = comp.simNodeId ?? comp.id;
          const node =
            sim.flowNodes.get(nodeId) ?? sim.flowNodes.get(`${comp.id}-primary`);
          const flows = sim.flowConnections
            .filter((f) => f.fromNodeId === nodeId || f.toNodeId === nodeId)
            .map((f) => ({
              path: `${f.fromNodeId} -> ${f.toNodeId}`,
              massFlowKgS: Number(((f as any).massFlowRate ?? 0).toFixed(2)),
            }));
          out[comp.id] = node
            ? {
                pressureBar: barFromPa(node.fluid.pressure),
                temperatureC: cFromK(node.fluid.temperature),
                massKg: Math.round(node.fluid.mass),
                volumeM3: Number(node.volume.toFixed(2)),
                phase: node.fluid.phase,
                quality:
                  node.fluid.phase === 'two-phase'
                    ? Number(node.fluid.quality.toFixed(3))
                    : undefined,
                flows,
              }
            : { error: 'no flow node for this component' };
        }
        return { simTimeS: Math.round(sim.time), components: out };
      }
      // Plant-wide summary
      const n = sim.neutronics;
      const nodes: Record<string, unknown> = {};
      for (const [id, node] of sim.flowNodes) {
        nodes[id] = {
          pressureBar: barFromPa(node.fluid.pressure),
          temperatureC: cFromK(node.fluid.temperature),
          massKg: Math.round(node.fluid.mass),
          phase: node.fluid.phase,
        };
      }
      return {
        simTimeS: Math.round(sim.time),
        reactor: n
          ? {
              powerMW: Number((n.power / 1e6).toFixed(2)),
              nominalMW: Number((n.nominalPower / 1e6).toFixed(1)),
              scrammed: n.scrammed,
              reactivity: n.reactivity,
            }
          : undefined,
        nodes,
      };
    }

    case 'add_component': {
      const modeErr = requireConstruction(host);
      if (modeErr) return err(modeErr);
      const type = String(input.type ?? '');
      const compName = String(input.name ?? '');
      if (!type || !compName) return err('type and name are required');
      let containedById: string | undefined;
      let container: PlantComponent | null = null;
      if (input.containedBy) {
        container = resolveComponent(host, String(input.containedBy));
        if (!container) return err(`No container named "${input.containedBy}"`);
        containedById = container.id;
      }
      const posIn = input.position as { x?: unknown; y?: unknown } | undefined;
      let position: { x: number; y: number };
      if (posIn && Number.isFinite(posIn.x) && Number.isFinite(posIn.y)) {
        position = { x: Number(posIn.x), y: Number(posIn.y) };
      } else if (container) {
        // Default into the container's footprint center
        position = { x: container.position.x, y: container.position.y };
      } else {
        position = autoPosition(host);
      }
      const id = host.constructionManager.createComponent({
        type,
        name: compName,
        position,
        properties: {
          name: compName,
          ...((input.properties as Record<string, unknown>) ?? {}),
        },
        containedBy: containedById,
      });
      if (!id) {
        return err(
          `createComponent rejected type "${type}". Check the type key against list_component_types.`
        );
      }
      host.refreshCostPanel();
      record(`Jack added ${type} "${compName}" (${id})`);
      const comp = host.plantState.components.get(id)!;
      return { ok: true, created: componentDetails(host, comp) };
    }

    case 'edit_component': {
      const modeErr = requireConstruction(host);
      if (modeErr) return err(modeErr);
      const comp = resolveComponent(host, String(input.component ?? ''));
      if (!comp) return err(`No component named "${input.component}"`);
      const changes = (input.changes as Record<string, unknown>) ?? {};
      const changeKeys = Object.keys(changes);
      if (changeKeys.length === 0) return err('changes is empty');
      // updateComponent silently ignores properties it doesn't apply, so catch
      // both typos and CROSS-TYPE mistakes (a real property from a different
      // component type, e.g. `setpoint` on a pump) before reporting success.
      // Validate against THIS component's editable schema when we can resolve
      // it; fall back to the global union otherwise. GENERIC_EDIT_KEYS are the
      // properties updateComponent applies to any component type, so they're
      // valid even when absent from a given type's dialog schema.
      const GENERIC_EDIT_KEYS = new Set([
        'name', 'elevation', 'height', 'diameter', 'length', 'pressureRating', 'volume',
      ]);
      const editable = editablePropertyNames(comp);
      const canValidateType = editable.size > 0;
      const appliesToThis = (k: string) =>
        GENERIC_EDIT_KEYS.has(k) ||
        (canValidateType ? editable.has(k) : isKnownProperty(k));
      const ignoredKeys = changeKeys.filter((k) => !appliesToThis(k));
      if (ignoredKeys.length === changeKeys.length) {
        const key = catalogKeyForComponent(comp);
        const props = canValidateType
          ? `Editable properties of ${comp.label ?? comp.id} (a "${key}"): ${[...editable].join(', ')}.`
          : 'Property names come from the parts catalog.';
        return err(
          `None of these properties apply to ${comp.label ?? comp.id}: ${ignoredKeys.join(', ')}. ` +
            `${props} (Use move_component for position.)`
        );
      }
      const ok = host.constructionManager.updateComponent(comp.id, changes);
      if (!ok) return err(`updateComponent failed for ${comp.id}`);
      host.refreshCostPanel();
      const appliedKeys = changeKeys.filter((k) => appliesToThis(k));
      record(
        `Jack edited ${comp.id}: set ${appliedKeys
          .map((k) => `${k}=${JSON.stringify(changes[k])}`)
          .join(', ')}`
      );
      return {
        ok: true,
        ...(ignoredKeys.length > 0
          ? {
              warning: `These properties don't exist on a "${catalogKeyForComponent(
                comp
              )}" and were IGNORED: ${ignoredKeys.join(
                ', '
              )}. Do not report them as changed.`,
            }
          : {}),
        updated: componentDetails(host, comp),
      };
    }

    case 'move_component': {
      const modeErr = requireConstruction(host);
      if (modeErr) return err(modeErr);
      const comp = resolveComponent(host, String(input.component ?? ''));
      if (!comp) return err(`No component named "${input.component}"`);
      if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) {
        return err('x and y must be numbers (plan meters)');
      }
      const x = Number(input.x);
      const y = Number(input.y);
      const dx = x - comp.position.x;
      const dy = y - comp.position.y;
      comp.position.x = x;
      comp.position.y = y;
      // Pipes carry a second endpoint; translate it with the move
      const end = (comp as any).endPosition;
      if (end && Number.isFinite(end.x) && Number.isFinite(end.y)) {
        end.x += dx;
        end.y += dy;
      }
      // Update building containment from the destination, like the move UI.
      // Non-building containment (e.g. a core inside a vessel) is left alone.
      let containment = 'unchanged';
      const currentContainer = comp.containedBy
        ? host.plantState.components.get(comp.containedBy)
        : undefined;
      const containedByNonBuilding = currentContainer && currentContainer.type !== 'building';
      if (comp.type !== 'building' && !containedByNonBuilding) {
        const b = findContainingBuilding(host, comp.position);
        const prevB = currentContainer?.type === 'building' ? currentContainer.id : null;
        if ((b?.id ?? null) !== prevB) {
          if (b) (comp as any).containedBy = b.id;
          else delete (comp as any).containedBy;
          containment = b
            ? `now inside ${b.label ?? b.id}`
            : 'now outside any building';
          host.refreshCostPanel();
        }
      }
      record(`Jack moved ${comp.id} to (${x}, ${y}) — containment ${containment}`);
      return { ok: true, moved: comp.id, position: { x, y }, containment };
    }

    case 'connect_components': {
      const modeErr = requireConstruction(host);
      if (modeErr) return err(modeErr);
      const from = resolveComponent(host, String(input.from ?? ''));
      const to = resolveComponent(host, String(input.to ?? ''));
      if (!from) return err(`No component named "${input.from}"`);
      if (!to) return err(`No component named "${input.to}"`);

      const pickPort = (
        comp: PlantComponent,
        nameHint: unknown,
        outward: boolean
      ) => {
        const dirOk = (d: string) => d === 'both' || d === (outward ? 'out' : 'in');
        if (nameHint) {
          const hint = String(nameHint).toLowerCase();
          const named = comp.ports.find((p) =>
            p.id.toLowerCase().endsWith(`-${hint}`) || p.id.toLowerCase() === hint
          );
          if (!named) {
            return {
              error: `No port matching "${nameHint}" on ${comp.id}. Ports: ${comp.ports
                .map((p) => p.id)
                .join(', ')}`,
            };
          }
          return { port: named };
        }
        const free = comp.ports.find((p) => !p.connectedTo && dirOk(p.direction));
        const any = comp.ports.find((p) => dirOk(p.direction)) ?? comp.ports[0];
        const port = free ?? any;
        if (!port) return { error: `${comp.id} has no ports` };
        return { port };
      };

      const fromPick = pickPort(from, input.fromPort, true);
      if ('error' in fromPick) return err(fromPick.error!);
      const toPick = pickPort(to, input.toPort, false);
      if ('error' in toPick) return err(toPick.error!);

      const props = (input.properties as Record<string, unknown>) ?? {};
      let flowArea = typeof props.flowArea === 'number' ? props.flowArea : undefined;
      if (flowArea === undefined && typeof props.diameter === 'number') {
        flowArea = (Math.PI * props.diameter * props.diameter) / 4;
      }
      const ok = host.constructionManager.createConnection(
        fromPick.port!.id,
        toPick.port!.id,
        typeof props.fromElevation === 'number' ? props.fromElevation : undefined,
        typeof props.toElevation === 'number' ? props.toElevation : undefined,
        flowArea,
        typeof props.length === 'number' ? props.length : undefined
      );
      if (!ok) {
        return err(
          `createConnection failed (${fromPick.port!.id} -> ${toPick.port!.id}): ` +
          (host.constructionManager.takeRefusal() ?? 'see console')
        );
      }
      host.refreshCostPanel();
      record(`Jack connected ${fromPick.port!.id} -> ${toPick.port!.id}`);
      return {
        ok: true,
        connected: `${fromPick.port!.id} -> ${toPick.port!.id}`,
        flowArea,
      };
    }

    case 'delete_component': {
      const modeErr = requireConstruction(host);
      if (modeErr) return err(modeErr);
      const comp = resolveComponent(host, String(input.component ?? ''));
      if (!comp) return err(`No component named "${input.component}"`);
      const label = comp.label ?? comp.id;
      const ok = host.constructionManager.deleteComponent(comp.id);
      if (!ok) return err(`deleteComponent failed for ${comp.id}`);
      host.refreshCostPanel();
      record(`Jack deleted ${comp.type} "${label}" (${comp.id})`);
      return { ok: true, deleted: comp.id };
    }

    case 'list_state_paths': {
      const sim = host.getSimState();
      if (!sim) return err('No simulation has been run yet.');
      return execListStatePaths(input, sim);
    }

    case 'query_history':
      return execQueryHistory(input, host.getHistoryStates);

    case 'plot_history':
      return execPlotHistory(input, host.getHistoryStates, record, host.getSimState()?.time);

    case 'file_car':
      return fileCarReport(input, host, record);

    default:
      return err(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Corrective Action Reports (Jack's bug reports), persisted server-side to
// the Firestore "jack-cars" collection via the fileCar cloud function - or,
// when the dev server is serving this page, written to a file under cars/
// instead and sent nowhere (see localCarSink below and vite.config.ts).
//
// A CAR carries the user's own data off their machine - Jack's description
// quotes their plant and their words, and the context block carries the
// browser user-agent - so the send is gated on an explicit consent dialog
// (jack-car-consent.ts). Denial is final: nothing is transmitted and nothing
// is parked locally. A user who has chosen "don't ask again" skips the dialog
// but still gets a notice per send, with a one-click revoke.
// ---------------------------------------------------------------------------

const PROD_CAR_ENDPOINT =
  'https://us-central1-unityriskresearch.cloudfunctions.net/fileCar';

/** Follows the jack-endpoint localStorage override so the emulator works. */
function carEndpoint(): string {
  const chat = localStorage.getItem('jack-endpoint');
  if (chat && chat.includes('jackChat')) return chat.replace('jackChat', 'fileCar');
  return PROD_CAR_ENDPOINT;
}

/**
 * Where a report filed from THIS build goes: the dev server's sink when one
 * is serving the page (vite.config.ts localCarSink), else null for the
 * Firestore round trip. A built bundle has the define baked in as null, so
 * the deployed app never probes a localhost route.
 */
function localCarSink(): string | null {
  return typeof __CAR_LOCAL_SINK__ === 'string' ? __CAR_LOCAL_SINK__ : null;
}

/**
 * True when a report filed now is written to a file instead of being sent.
 * The error dialog asks so it can describe what its button does truthfully.
 */
export function carSavesToFile(): boolean {
  return localCarSink() !== null;
}

/**
 * The outcome of one CAR, in the four ways it can end. `status` is what a
 * caller should branch on: `carId` is null both when the user declined and
 * when the site office could not be reached, so it cannot tell them apart.
 * `saved` is the dev-server path, where `carId` is the folder on disk.
 */
export interface FileCarResult {
  ok: true;
  status: 'filed' | 'saved' | 'declined' | 'parked';
  carId: string | null;
  note: string;
}

/**
 * The plant + sim state in the app's save format, as the text that goes into
 * design.json next to a locally-saved report. Identical to what
 * `scripts/car.ts fetch` writes out of a bundle, so the app's Import button
 * and repro-car.ts read either one the same way.
 */
function reproDesignJson(source: CarBundleSource | null): string | null {
  if (!source) return null;
  try {
    return JSON.stringify({
      ...serializePlantDesign(source.plant),
      simState: serializeSimulationState(source.simState),
    });
  } catch (e) {
    // The bundle carries the same data, so a report is still worth keeping
    // without this; design.json is the convenience copy.
    console.error('[CAR] Could not serialize the design for design.json:', e);
    return null;
  }
}

/**
 * File a Corrective Action Report. Jack calls this through his `file_car`
 * tool, and the simulation error dialog calls it directly (main.ts) so a
 * user who has just been shown a crash can report it without going through
 * the chat. Both paths get the same consent dialog and the same
 * reproduction bundle - the report's route in does not change what leaves
 * the machine, or who approves it.
 *
 * `input` carries the file_car tool's fields (title, description, severity,
 * component).
 */
export async function fileCarReport(
  input: Record<string, unknown>,
  host: JackHost,
  record: (description: string) => void = () => {},
  opts: {
    /** Who is filing, so the consent dialog can say so truthfully. */
    source?: 'jack' | 'user';
    /** Merged into the auto-collected context block (e.g. where it came from). */
    extraContext?: Record<string, unknown>;
  } = {}
): Promise<FileCarResult | { ok: false; error: string }> {
  const title = String(input.title ?? '').slice(0, 300);
  const description = String(input.description ?? '').slice(0, 8000);
  if (!title || !description) return err('file_car needs a title and a description');
  const sim = host.getSimState();
  const context = {
    mode: host.getMode(),
    simTime: sim?.time ?? null,
    selectedComponent: host.getSelectedComponentId(),
    componentCount: host.plantState.components.size,
    build: typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'unknown',
    userAgent: navigator.userAgent,
    ...(opts.extraContext ?? {}),
  };

  // The reproduction bundle (plant design + live state + rewind history) is
  // built BEFORE the dialog so the user approves its real contents and
  // size, not an estimate. A bundle that cannot be built is reported in the
  // dialog and in the tool result; the report itself still goes out.
  let bundle: { base64: string; summary: CarBundleSummary } | null = null;
  let attachmentError: string | null = null;
  const source = host.captureReproSource();
  if (source) {
    try {
      bundle = await buildCarBundle(source, CAR_BUNDLE_BUDGET);
    } catch (e) {
      attachmentError = e instanceof Error ? e.message : String(e);
      console.error('[CAR] Could not build the reproduction bundle:', e);
    }
  }

  // Served by the dev server: the report is written to a file in the repo
  // and goes nowhere else. The consent dialog is the gate on data LEAVING
  // the machine, and nothing does here, so it is skipped - and the bundle
  // always goes with the report, since the files are the whole point.
  const sink = localCarSink();
  if (sink) {
    const payload = {
      title,
      description,
      severity: input.severity,
      component: typeof input.component === 'string' ? input.component : undefined,
      context,
      bundle: bundle
        ? { encoding: 'gzip+base64', summary: bundle.summary, data: bundle.base64 }
        : null,
      design: reproDesignJson(source),
      attachmentError,
    };
    let saved: { dir?: string; files?: string[] };
    try {
      const resp = await fetch(sink, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await resp.json().catch(() => ({}))) as { dir?: string; files?: string[]; error?: string };
      if (!resp.ok) throw new Error(body.error ?? `HTTP ${resp.status}`);
      saved = body;
    } catch (e) {
      // Not reached in normal use: the sink is the same server that served
      // this page. Say so plainly rather than silently falling back to the
      // cloud, which would send data the user was never asked about.
      return err(
        `Could not save the report to a file (${e instanceof Error ? e.message : String(e)}). ` +
        'The dev server owns that route - check its console.'
      );
    }
    const dir = saved.dir ?? 'cars';
    record(`Bug report saved to ${dir}: ${title}`);
    return {
      ok: true,
      status: 'saved',
      carId: dir,
      note:
        `Report written to ${dir}/ on this machine (${(saved.files ?? []).join(', ')}) - ` +
        'it was NOT sent anywhere, because this build is served by the dev server. ' +
        `Reproduce it with: npx tsx scripts/repro-car.ts ${dir} --from 0` +
        (bundle ? '' : attachmentError
          ? ` No reproduction bundle could be built (${attachmentError}).`
          : ' No simulation has been built yet, so there is no reproduction bundle.'),
    };
  }

  // Nothing leaves the machine without the user seeing it first. The dialog
  // shows the full payload verbatim; the user can also keep the report but
  // withhold the auto-collected context block and/or the bundle.
  const consent = await requestCarConsent({
    title,
    description,
    severity: input.severity,
    component: typeof input.component === 'string' ? input.component : undefined,
    context,
    attachment: bundle ? describeBundle(bundle.summary) : null,
    attachmentError,
    source: opts.source ?? 'jack',
  });
  if (!consent.approved) {
    // Declined means declined: not sent, and NOT parked in localStorage
    // either. Tell the model plainly so it doesn't claim it filed one.
    record(`CAR not filed - user declined to send: ${title}`);
    return {
      ok: true,
      status: 'declined',
      carId: null,
      note:
        'The user declined to send this report, so nothing was submitted. ' +
        'Do not say it was filed, and do not retry without being asked.',
    };
  }

  const payload = {
    title,
    description,
    severity: input.severity,
    component: typeof input.component === 'string' ? input.component : undefined,
    ...(consent.includeContext ? { context } : {}),
  };
  const attached = consent.includeAttachment && bundle ? bundle : null;
  const attachmentNote = attached
    ? ` The reproduction bundle went with it (${describeBundle(attached.summary).join('; ')}).`
    : bundle
      ? ' The user chose not to attach the plant/simulation bundle.'
      : attachmentError
        ? ` No plant/simulation bundle could be attached (${attachmentError}).`
        : ' No simulation has been built yet, so no plant/simulation bundle was attached.';
  try {
    const resp = await fetch(carEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        attached
          ? { ...payload, bundle: { encoding: 'gzip+base64', summary: attached.summary, data: attached.base64 } }
          : payload
      ),
    });
    if (!resp.ok) {
      let detail = '';
      try { detail = ((await resp.json()) as { error?: string }).error ?? ''; } catch { /* no body */ }
      throw new Error(`HTTP ${resp.status}${detail ? ` (${detail})` : ''}`);
    }
    const data = (await resp.json()) as { carId?: string; bundleChunks?: number };
    record(`Jack filed CAR ${data.carId ?? '?'}: ${title}${attached ? ' (with reproduction bundle)' : ''}`);
    if (consent.auto) notifyAutoFiled(title, 'sent');
    return {
      ok: true,
      status: 'filed',
      carId: data.carId ?? null,
      note: (consent.auto
        ? 'CAR filed with the site office. It was sent without asking, under the ' +
          "user's standing \"don't ask again\" choice - they were shown a notice " +
          'with a button to start asking again. Mention it was filed, briefly.'
        : 'CAR filed with the site office.') + attachmentNote,
    };
  } catch (e) {
    // Offline / endpoint not deployed: park the report locally so it isn't
    // lost, and tell the model honestly what happened. The bundle is NOT
    // parked - it is megabytes, far past what localStorage holds, and it
    // describes a moment that has passed by the time anything is retried.
    try {
      const key = 'meltdown_pending_cars';
      const pending = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown[];
      pending.push({ ...payload, failedAt: new Date().toISOString() });
      localStorage.setItem(key, JSON.stringify(pending.slice(-20)));
    } catch { /* storage full - the report is only in the chat log */ }
    record(`Jack wrote up a CAR (site office unreachable): ${title}`);
    if (consent.auto) notifyAutoFiled(title, 'parked');
    return {
      ok: true,
      status: 'parked',
      carId: null,
      note: `Couldn't reach the site office (${String(e)}); the report is parked in this browser (localStorage 'meltdown_pending_cars')` +
        (attached ? ', without the plant/simulation bundle.' : '.'),
    };
  }
}
