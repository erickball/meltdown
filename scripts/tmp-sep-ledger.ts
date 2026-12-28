import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import { drawAtEnd, zoneDrawEnthalpy } from '../src/simulation/operators/connection-hydraulics';
import { nodeVoidProfile } from '../src/simulation/operators/phase-profile';
const [p, sec, snap, id] = process.argv.slice(2);
const out = console.log.bind(console); console.log = () => {}; console.warn = () => {}; console.error = () => {};
const sim = buildSimFromFile(p, { minDt: 1e-6, maxDt: 0.5, relTol: 1e-3, deterministicMode: false, maxWallTimeMs: 5 });
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snap, 'utf-8')));
const s = sim.solver as any;
let prev: any = null; const end = sim.state.time + +sec; let ledger = '';
const h = (n: any, d: any) => (d.wLiquid > 0 ? d.wLiquid * zoneDrawEnthalpy(n, 'liquid', d) : 0) + (d.wMixture > 0 ? d.wMixture * zoneDrawEnthalpy(n, 'mixture', d) : 0) + (d.wVapor > 0 ? d.wVapor * zoneDrawEnthalpy(n, 'vapor', d) : 0);
const c0 = s.closureErrorNorm.bind(s);
s.closureErrorNorm = (a: any, b: any, dt: number) => {
  const r = c0(a, b, dt), lc = { ...s.pressureSolver.lastClosure, ...s.pressureSolver.dbg }, i = lc.ids.indexOf(id);
  const A = a.flowNodes.get(id), B = b.flowNodes.get(id);
  let row = '', dUt0 = 0;
  for (const c of b.flowConnections) {
    if (c.fromNodeId !== id && c.toNodeId !== id) continue;
    const w = c.massFlowRate, f = w >= 0;
    const da = drawAtEnd(a.flowNodes.get(f ? c.fromNodeId : c.toNodeId), c, f, Math.abs(w));
    const db = drawAtEnd(b.flowNodes.get(f ? c.fromNodeId : c.toNodeId), c, f, Math.abs(w));
    const na = a.flowNodes.get(f ? c.fromNodeId : c.toNodeId), nb = b.flowNodes.get(f ? c.fromNodeId : c.toNodeId);
    const ha = h(na, da), hb = h(nb, db);
    const sign = (c.toNodeId === id) === f ? 1 : -1;
    dUt0 += sign * Math.abs(w) * ha * dt;
    const w0 = a.flowConnections.find((x: any) => x.id === c.id).massFlowRate;
    row += ` | ${sign > 0 ? 'in' : 'out'} ${w0.toFixed(1)}>${w.toFixed(1)} h ${(ha / 1e3).toFixed(1)}>${(hb / 1e3).toFixed(1)} rho ${da.rho.toFixed(0)}>${db.rho.toFixed(0)}`;
  }
  const lv = (n: any) => (nodeVoidProfile(n).level / n.height).toFixed(3);
  ledger = `${a.time.toFixed(3)} dt ${(dt * 1e3).toFixed(0)} cl ${(r / s.config.closureTol).toFixed(2)} ${s.lastClosureNode} dP pred ${(lc.dP[i] / 1e5).toFixed(4)} act ${((B.fluid.pressure - A.fluid.pressure) / 1e5).toFixed(4)} m ${A.fluid.mass.toFixed(1)}>${B.fluid.mass.toFixed(1)} x ${A.fluid.quality.toFixed(4)}>${B.fluid.quality.toFixed(4)} lvl ${lv(A)}>${lv(B)} sw ${A.swirl?.speed.toFixed(2)} dU ${((B.fluid.internalEnergy - A.fluid.internalEnergy) / 1e3).toFixed(0)} start-priced ${(dUt0 / 1e3).toFixed(0)} kJ` + row;
  const dM = B.fluid.mass - A.fluid.mass, dU = B.fluid.internalEnergy - A.fluid.internalEnergy;
  const be = lc.beta[i], hr = lc.hNode[i];
  const lin = dM / (lc.c[i] * dt) + be * (dU - hr * dM);
  let mM = 0, mU = 0; for (const x of lc.moved) { if (x.a === i) { mM -= x.w; mU -= x.w * x.ha; } if (x.b === i) { mM += x.w; mU += x.w * x.hb; } }
  mU += lc.q[i]; mM *= dt; mU *= dt;
  ledger += ` || solve dM ${mM.toFixed(2)} act ${dM.toFixed(2)}; solve dU ${(mU / 1e3).toFixed(0)} act ${(dU / 1e3).toFixed(0)} (worth ${(be * (dU - mU) / 1e5).toFixed(3)} bar); tangent on act ${(lin / 1e5).toFixed(3)}; q ${(lc.q[i] / 1e6).toFixed(2)} MW`;
  return r;
};
s.onSubstepComplete = () => out('ok  ' + ledger); s.onStepRejected = () => out('REJ ' + ledger);
while (sim.state.time < end) sim.state = s.advance(sim.state, 0.6).state;
