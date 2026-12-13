/**
 * Is the plant sitting on its design point, and if not, which way is it off?
 *
 * Prints the six numbers a steam plant's design point is quoted as, together,
 * because they are not independent and arguing about any one of them alone
 * goes wrong: reactor power, core outlet and inlet temperature, helium flow,
 * feedwater flow, and steam outlet temperature. With the helium flow held,
 *
 *     P = m_He * cp * (T_core_out - T_core_in)
 *
 * so once a controller pins the outlet temperature, the steam generator's own
 * UA fixes the inlet, and power is left over - there is no freedom left for a
 * controller to hold it. Which of the six a plant actually controls is
 * therefore a design decision, and this is the view that shows what it cost.
 *
 * Core inlet is read as the helium arriving at the core, not inferred from
 * power, so the identity above can be used as a CHECK rather than as a
 * definition.
 *
 * Usage: npx tsx scripts/probe-plant-design-point.ts <preset.json> <seconds> [printEvery]
 */
import { buildSimFromFile } from './lib/sim-harness';
import { evaluateOtsgSections } from '../src/simulation/operators/otsg-operator';

const [presetPath, secArg, everyArg] = process.argv.slice(2);
const seconds = parseFloat(secArg ?? '3000');
const every = parseFloat(everyArg ?? '300');
const sim = buildSimFromFile(presetPath);

const CP_HE = 5193; // J/kg-K
const C = (K: number) => (K - 273.15).toFixed(1);

/** A named connection's flow, loudly if it is not there - a probe that
 *  reports NaN for a connection the factory has folded away is worse than one
 *  that stops, because the number it prints looks like a measurement. */
const flow = (id: string) => {
  const c = sim.state.flowConnections.find(x => x.id === id);
  if (!c) {
    throw new Error(
      `[probe] connection '${id}' does not exist. Available ids containing the ` +
      `same component: ${sim.state.flowConnections.map(x => x.id)
        .filter(x => id.split('-').some(p => p.length > 3 && x.includes(p)))
        .join(', ') || '(none)'}`);
  }
  return c.massFlowRate;
};

/** Total helium the circulators are delivering. */
const heliumFlow = () => flow('flow-pump-1a-cv-1') + flow('flow-pump-1b-cv-1');

let next = 0;
const end = sim.state.time + seconds;
while (sim.state.time < end) {
  sim.state = sim.solver.advance(sim.state, 0.05).state;
  sim.state.pendingEvents = [];
  if (sim.state.time < next) continue;
  next += every;

  const s = sim.state;
  const n = s.neutronics;
  // The core's own cells: cb-1 is the BOTTOM level and so the outlet, with
  // helium flowing down (coreBarrelPortNodeId). The top cell is the inlet.
  const outlet = s.flowNodes.get('cb-1')!;
  // Core INLET is the downcomer, not the core's top cell: the gas picks up a
  // large part of its rise inside the first cell, so the top cell reads
  // hundreds of kelvin above the helium actually arriving. rv-1 is the
  // reactor vessel downcomer, which is what sees cold inlet helium.
  const inlet = s.flowNodes.get('rv-1')!;
  const tube = s.flowNodes.get('hx-1-tube')!;
  const steam = evaluateOtsgSections(s, 'hx-1-tube', tube).ev.TSteamOut;
  const feed = flow('flow-val-fwiv-1-hx-1') + flow('flow-val-fwiv-2-hx-1');
  const wHe = heliumFlow();

  const TOut = outlet.fluid.temperature;
  const TIn = inlet.fluid.temperature;
  // The identity, as a check on the two temperatures actually measured
  const PFromHe = wHe * CP_HE * (TOut - TIn);

  console.log(
    `t=${s.time.toFixed(0)} P=${(n.power / 1e6).toFixed(1)}MWt (${(100 * n.power / n.nominalPower).toFixed(1)}%) ` +
    `rods=${(100 * n.controlRodPosition).toFixed(1)}% | ` +
    `He ${wHe.toFixed(2)}kg/s ${C(TOut)}->${C(TIn)} dT=${(TOut - TIn).toFixed(0)} ` +
    `=> ${(PFromHe / 1e6).toFixed(1)}MW | ` +
    `FW ${feed.toFixed(2)}kg/s steam ${C(steam)}`);
}
