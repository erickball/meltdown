/** Dump the OTSG tube ledger against the node's own totals at a captured
 *  state, and sweep the volume residual R(P) over the whole sub-critical
 *  range, so a "needs more than 220 bar to pack" throw can be read directly:
 *  what the leftovers are being handed, and where the residual actually sits.
 *
 *    npx tsx scripts/probe-otsg-ledger-state.ts <preset.json> <snap.json> [tubeId]
 *
 *  PS=150,160,170 overrides the pressures swept. The two columns to read
 *  first are U1/U - above 1 the economizer claims energy the node does not
 *  have, and the leftovers go negative - and `resid`, which must fall
 *  monotonically through zero for the closure's root find to bracket.
 */
import * as fs from 'fs';
import { buildSimFromFile } from './lib/sim-harness';
import { deserializeSimulationState } from '../src/simulation/serialization';
import { otsgPartitionAtP, saturationAtP } from '../src/simulation/otsg';
import { otsgWallPin, classifyOtsgFlows, tubeWaterState } from '../src/simulation/operators/otsg-operator';
import { calculateState } from '../src/simulation/water-properties';

const [presetPath, snapPath, tubeArg] = process.argv.slice(2);
if (!presetPath || !snapPath) {
  console.error('usage: probe-otsg-ledger-state.ts <preset.json> <snap.json> [tubeId]');
  process.exit(2);
}
const sim = buildSimFromFile(presetPath);
sim.state = deserializeSimulationState(JSON.parse(fs.readFileSync(snapPath, 'utf-8')));

const ids = tubeArg ? [tubeArg]
  : [...sim.state.flowNodes.entries()].filter(([, n]) => (n as any).otsg).map(([id]) => id);

for (const id of ids) {
  const node = sim.state.flowNodes.get(id)!;
  const cfg: any = (node as any).otsg;
  const water = tubeWaterState(node);
  const flows = classifyOtsgFlows(sim.state, id, node, node.fluid.pressure);
  const pin = otsgWallPin(sim.state, node, flows);
  const V = node.volume;
  const m = node.fluid.mass, U = water.energy;
  const bulk = calculateState(1, U / m, V / m);
  const m1 = cfg.m1, U1 = cfg.U1 ?? NaN;
  const mR = m - m1, UR = U - U1;
  console.log(`\n=== ${id} at t=${sim.state.time.toFixed(3)} s ===`);
  console.log(`  totals     m=${m.toFixed(2)} kg  U=${(U / 1e6).toFixed(1)} MJ  u=${(U / m / 1e3).toFixed(1)} kJ/kg  ` +
    `V=${V.toFixed(4)} m3  v=${(V / m).toExponential(4)}`);
  console.log(`  bulk EOS   P=${(bulk.pressure / 1e5).toFixed(2)} bar  T=${bulk.temperature.toFixed(2)} K  ` +
    `x=${bulk.quality?.toExponential(3)}  phase=${bulk.phase}`);
  console.log(`  published  P=${(node.fluid.pressure / 1e5).toFixed(2)} bar`);
  console.log(`  ledger     m1=${m1.toFixed(2)} kg  U1=${(U1 / 1e6).toFixed(1)} MJ  ` +
    `u1=${(U1 / m1 / 1e3).toFixed(1)} kJ/kg  uFRef=${(cfg.uFRef / 1e3).toFixed(1)} kJ/kg`);
  console.log(`  leftovers  mR=${mR.toFixed(3)} kg  UR=${(UR / 1e6).toFixed(1)} MJ  ` +
    `uR=${(UR / mR / 1e3).toFixed(0)} kJ/kg   <-- what sets the residual`);
  console.log(`  feed       uFeed=${(flows.uFeed / 1e3).toFixed(1)} kJ/kg  WSteam=${pin.WSteam.toFixed(2)} kg/s`);
  const satB = saturationAtP(bulk.pressure);
  console.log(`  sat@bulkP  u_f=${(satB.u_f / 1e3).toFixed(1)}  u_g=${(satB.u_g / 1e3).toFixed(1)} kJ/kg  ` +
    `v_f=${satB.v_f.toExponential(4)}  v_g=${satB.v_g.toExponential(4)}  T=${satB.T.toFixed(2)} K`);

  console.log('\n    P bar   u_f@P    m1      u1     v1 mL/kg    m2    uR kJ/kg  v2 mL/kg   U1/U     Vsum      resid     regime');
  for (const Pbar of (process.env.PS ?? '1,2,5,10,15,21,30,50,80,120,150,165,175,185,200,215,219').split(',').map(Number)) {
    try {
      const r = otsgPartitionAtP(Pbar * 1e5, {
        massTotal: m, UTotal: U,
        slug: { m1, U1, uFRef: cfg.uFRef },
        du3: 0, vRatio1: 1,
      });
      const U1p = r.m1 * r.u1, uR = (U - U1p) / (m - r.m1);
      console.log(`  ${Pbar.toFixed(0).padStart(7)} ${(r.sat.u_f / 1e3).toFixed(0).padStart(6)} ` +
        `${r.m1.toFixed(1).padStart(8)} ${(r.u1 / 1e3).toFixed(0).padStart(6)} ` +
        `${(r.v1 * 1e6).toFixed(2).padStart(9)} ${r.m2.toFixed(1).padStart(8)} ` +
        `${(uR / 1e3).toFixed(0).padStart(8)} ${(r.v2 * 1e6).toFixed(1).padStart(10)} ` +
        `${(U1p / U).toFixed(4).padStart(8)} ${r.Vsum.toExponential(3).padStart(10)} ` +
        `${(r.Vsum - V).toExponential(3).padStart(11)}  ${r.regime}`);
    } catch (e) {
      console.log(`  ${Pbar.toFixed(0).padStart(7)}  threw: ${(e as Error).message.slice(0, 120)}`);
    }
  }
}
