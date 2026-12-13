/**
 * Walls lose strength when they get hot, and blowout panels let go on a
 * differential.
 *
 * Two mechanisms, both added so that a building's failure is governed by
 * something other than its cold rating:
 *
 *  - hotStrengthFactor: burstPressure and collapsePressure are built on a
 *    ROOM-TEMPERATURE ultimate, so every failure check derates them by the
 *    strength the wall has at its own temperature. The curves are code tables
 *    (EN 1993-1-2 for steel, EN 1992-1-2 for rebar), so these checks pin the
 *    table values rather than a fit.
 *  - blowout panels: differential-actuated, never reseat. The differential
 *    part is the point - a panel in a wall between two compartments that
 *    pressurise together must stay shut.
 *
 * tan-3 in scripts/tankburst.json is the subject for the derating checks, the
 * same node test-rupture-gate uses: 275.6 bar threshold, sitting at 15 bar
 * inside a 1 bar building, so nothing else in the plant cares what we do to
 * its pressure.
 */
import { buildSimFromFile, buildSimFromPlantJson } from './lib/sim-harness';
import { ControlSystemOperator } from '../src/simulation/operators/control-system';
import {
  BurstCheckOperator, effectiveThreshold, hotCollapseThreshold,
} from '../src/simulation/operators/burst-operator';
import {
  hotStrengthFactor, interpolateHotStrength, rebarHotStrengthFactor, MATERIALS,
  modulusRetentionFactor, yieldRetentionFactor,
} from '../src/simulation/materials';
import { buildingRatingForWall, buildingBurstFace } from '../src/simulation/wall-sizing';
import { wallSegmentThicknesses } from '../src/simulation/solid-properties';
import type { SimulationState } from '../src/simulation/types';

let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${what}${ok || !detail ? '' : ` - ${detail}`}`);
  if (!ok) failures++;
};
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

const NODE = 'tan-3';

function fresh(): SimulationState {
  const log = console.log;
  console.log = () => {};
  try {
    return buildSimFromFile('scripts/tankburst.json').state;
  } finally {
    console.log = log;
  }
}

console.log('\nHOT-STRENGTH CURVES');
{
  // EN 1993-1-2 Table 3.1 for carbon steel: full strength to 400 C, then the
  // tabulated knockdowns. Table values, so they must come back exactly.
  check(hotStrengthFactor('low-alloy-steel', 293.15) === 1,
    'low-alloy steel at 20 C has all of its strength');
  check(hotStrengthFactor('low-alloy-steel', 673.15) === 1,
    'and still all of it at 400 C - carbon steel does not start losing early');
  check(near(hotStrengthFactor('low-alloy-steel', 873.15), 0.47, 1e-9),
    'at 600 C it is down to the tabulated 0.47',
    `got ${hotStrengthFactor('low-alloy-steel', 873.15)}`);
  check(near(hotStrengthFactor('low-alloy-steel', 773.15), 0.78, 1e-9),
    'at 500 C, 0.78');

  // Interpolation between table points, and the ordering that matters
  const at550 = hotStrengthFactor('low-alloy-steel', 823.15);
  check(near(at550, (0.78 + 0.47) / 2, 1e-9),
    '550 C interpolates linearly between the 500 and 600 C points',
    `got ${at550}`);

  // Austenitic stainless loses ultimate immediately but holds it at red heat
  check(near(hotStrengthFactor('stainless-304', 373.15), 0.87, 1e-9),
    'stainless 304 is already at 0.87 by 100 C',
    `got ${hotStrengthFactor('stainless-304', 373.15)}`);
  check(hotStrengthFactor('stainless-304', 973.15) > hotStrengthFactor('low-alloy-steel', 973.15),
    'but at 700 C it beats carbon steel, which is the whole reason to use it',
    `304 ${hotStrengthFactor('stainless-304', 973.15)} vs low-alloy ${hotStrengthFactor('low-alloy-steel', 973.15)}`);

  // 800H is the hot-duct material: it must beat both at hot-duct temperature
  const T_DUCT = 1023.15; // 750 C
  check(hotStrengthFactor('alloy-800h', T_DUCT) > hotStrengthFactor('stainless-304', T_DUCT),
    '800H beats 304 at 750 C hot-duct temperature',
    `800H ${hotStrengthFactor('alloy-800h', T_DUCT).toFixed(3)} vs 304 ${hotStrengthFactor('stainless-304', T_DUCT).toFixed(3)}`);
  check(hotStrengthFactor('alloy-800h', T_DUCT) < 0.7,
    'but even 800H has lost a third of its strength there - the point of the exercise',
    `got ${hotStrengthFactor('alloy-800h', T_DUCT).toFixed(3)}`);

  // Rebar shares the carbon-steel curve (EN 1992-1-2 Table 3.2a == EN 1993-1-2
  // Table 3.1), and a concrete wall only weakens through its steel
  check(rebarHotStrengthFactor(673.15) === 1,
    'rebar keeps full strength to 400 C, so a blowdown does not weaken a cavity');
  check(near(rebarHotStrengthFactor(873.15), 0.47, 1e-9),
    'and follows the same table as carbon steel at 600 C');

  // Every curve must reach zero and stay there - nothing molten holds pressure
  for (const m of Object.keys(MATERIALS) as (keyof typeof MATERIALS)[]) {
    check(hotStrengthFactor(m, 2000) === 0,
      `${m} carries nothing at 2000 K`,
      `got ${hotStrengthFactor(m, 2000)}`);
  }
  // Monotonic: strength must never rise with temperature
  for (const m of Object.keys(MATERIALS) as (keyof typeof MATERIALS)[]) {
    let worst = '';
    for (let T = 300; T <= 1600; T += 10) {
      if (hotStrengthFactor(m, T + 10) > hotStrengthFactor(m, T) + 1e-12) {
        worst = `${T} K -> ${T + 10} K`;
        break;
      }
    }
    check(worst === '', `${m} never gets stronger as it heats`, worst);
  }
  // Below the first table point the factor holds, it does not extrapolate up
  check(interpolateHotStrength([[20, 1], [600, 0.5]], 100) === 1,
    'below the table the first value holds rather than extrapolating');
}

console.log('\nWHICH EUROCODE COLUMN EACH TABLE CARRIES');
{
  // EN 1993-1-2 Annex C Table C.1 gives 1.4301 four separate factors, and
  // hotStrength spent a long time holding the wrong one of them: it carried
  // k_0.2p,theta (proof) while its comment claimed k_2,theta, so every
  // stainless burst pressure in the model derated on the yield curve. The
  // three tables below are now three DIFFERENT columns, and this section
  // exists so that collapsing any two of them back together fails loudly.
  //
  // Spot values are pinned at 400 C, where the columns are furthest apart and
  // a swap is unmistakable: k_u 0.72, k_0.2p 0.60, k_E 0.84.
  const T400 = 673.15;
  check(near(hotStrengthFactor('stainless-304', T400), 0.72, 1e-9),
    "304's hotStrength is k_u,theta - 0.72 at 400 C, the ULTIMATE column",
    `got ${hotStrengthFactor('stainless-304', T400)} (0.60 means it is back on k_0.2p)`);
  check(near(yieldRetentionFactor('stainless-304', T400), 0.60, 1e-9),
    "and its yieldRetention is k_0.2p,theta - 0.60 at 400 C, the PROOF column",
    `got ${yieldRetentionFactor('stainless-304', T400)}`);
  check(near(modulusRetentionFactor('stainless-304', T400), 0.84, 1e-9),
    'and its modulusRetention is k_E,theta - 0.84 at 400 C',
    `got ${modulusRetentionFactor('stainless-304', T400)}`);

  // The structural relationship, not just three numbers: for an austenitic the
  // ultimate ratio must sit ABOVE the proof ratio everywhere the two differ,
  // because proof strength is what falls off first. If they ever come back out
  // equal across the whole range, the tables have been merged again.
  let everStrictlyAbove = false;
  let inverted = '';
  for (let tC = 20; tC <= 1200; tC += 5) {
    const T = tC + 273.15;
    const kU = hotStrengthFactor('stainless-304', T);
    const kY = yieldRetentionFactor('stainless-304', T);
    if (kU < kY - 1e-12) { inverted = `${tC} C: k_u ${kU} < k_0.2p ${kY}`; break; }
    if (kU > kY + 1e-12) everStrictlyAbove = true;
  }
  check(inverted === '',
    "304's ultimate ratio is never BELOW its proof ratio",
    inverted);
  check(everStrictlyAbove,
    'and is strictly above it somewhere, so the two tables are not the same ' +
    'column pasted twice',
    'k_u == k_0.2p at every temperature - hotStrength has been re-merged with ' +
    'yieldRetention');

  // Carbon steel is the opposite case and must NOT be "fixed" the same way:
  // EN 1993-1-2 tabulates no ultimate column for it, so hotStrength carries
  // k_y,theta as a documented stand-in and the two rows are deliberately
  // identical. Pin that too, so the duplication reads as intentional rather
  // than as the stainless bug repeated.
  for (const tC of [400, 500, 600, 700, 800]) {
    const T = tC + 273.15;
    check(near(hotStrengthFactor('low-alloy-steel', T),
      yieldRetentionFactor('low-alloy-steel', T), 1e-12),
      `low-alloy steel's ultimate stand-in equals its k_y,theta at ${tC} C, ` +
      'by design - the Eurocode gives carbon steel no ultimate column',
      `${hotStrengthFactor('low-alloy-steel', T)} vs ${yieldRetentionFactor('low-alloy-steel', T)}`);
  }

  // What is NOT a law: that a material's ultimate RATIO exceeds its yield
  // ratio. 800H's two rows cross at 871 C (ultimate 0.38, yield 0.44), and
  // that is not an error - the rows are normalised to different 21 C bases
  // (517 MPa UTS against ~205 MPa annealed yield), so the ratios are
  // dimensionless numbers in different units and may order either way. The
  // 1.4301 columns above happen not to cross, but that is a property of Table
  // C.1, not a physical necessity, which is why it is checked only there.
  //
  // The invariant that IS physical, and the one the model consumes: the
  // absolute hot ultimate stress must stay above the absolute hot yield
  // stress, or a wall would be predicted to yield-collapse at a load higher
  // than the one that bursts it. Checked on the products the operators
  // actually form - ultimateMPa*k_u against yieldMPa*k_y - which is where a
  // mismatched normalisation basis would do real damage.
  for (const m of Object.keys(MATERIALS) as (keyof typeof MATERIALS)[]) {
    let bad = '';
    for (let tC = 20; tC <= 1100; tC += 5) {
      const T = tC + 273.15;
      const sU = MATERIALS[m].ultimateMPa * hotStrengthFactor(m, T);
      const sY = MATERIALS[m].yieldMPa * yieldRetentionFactor(m, T);
      if (sU < sY - 1e-9) { bad = `${tC} C: S_u ${sU.toFixed(1)} < S_y ${sY.toFixed(1)} MPa`; break; }
    }
    check(bad === '', `${m}'s hot ultimate stress never falls below its hot yield stress`, bad);
  }

  // The ordering across materials at hot-duct temperature, on the ULTIMATE
  // curve specifically. This is what the burst path actually uses, and the fix
  // moved 304 up: it must still lose to 800H, which is why 800H exists.
  const T_DUCT = 1023.15;
  check(hotStrengthFactor('stainless-304', T_DUCT)
    < hotStrengthFactor('alloy-800h', T_DUCT),
    'even on the corrected ultimate curve, 304 still loses to 800H at 750 C',
    `304 ${hotStrengthFactor('stainless-304', T_DUCT).toFixed(3)} vs ` +
    `800H ${hotStrengthFactor('alloy-800h', T_DUCT).toFixed(3)}`);
}

console.log('\nDERATED THRESHOLDS');
{
  const op = new BurstCheckOperator();

  // A cold wall is unaffected: the factor is 1 and the threshold is the cold one
  const cold = fresh();
  const bs = cold.burstStates!.get(NODE)!;
  const coldBurst = bs.burstPressure;
  cold.flowNodes.get(NODE)!.fluid.pressure = 15e5;
  const s1 = op.applyConstraints(cold, 0.1);
  const bs1 = s1.burstStates!.get(NODE)!;
  check(near(bs1.hotStrengthFactor ?? 0, 1, 1e-9),
    'a cold wall is credited with all of its strength',
    `got ${bs1.hotStrengthFactor}`);
  check(near(effectiveThreshold(bs1, false), coldBurst, 1),
    'so its effective threshold is its cold burst pressure');

  // Now the same wall, hot. 600 C steel keeps 0.47, so the threshold must fall
  // to 47% - and a pressure between the two must now burst it where it did not
  // before. This is the behaviour the whole change exists for.
  const hot = fresh();
  // Heat the METAL, not the fluid: tan-3 has a real wall thermal node, and
  // that node is what the wall temperature comes from (a hot gas transient
  // deliberately does NOT drag the wall with it). Heating the right thing is
  // also the only way this check exercises the path a real run uses.
  const metal = hot.thermalNodes.get(`${bs.componentId}-wall`);
  check(!!metal, 'tan-3 has a wall thermal node to heat');
  metal!.temperature = 873.15; // 600 C
  // Between 47% and 100% of the cold threshold: safe cold, fatal hot
  const between = 0.7 * coldBurst;
  hot.flowNodes.get(NODE)!.fluid.pressure = between;
  const h1 = op.applyConstraints(hot, 0.1);
  const h1bs = h1.burstStates!.get(NODE)!;
  check(h1bs.hotStrengthFactor !== undefined && h1bs.hotStrengthFactor < 0.6,
    'a 600 C wall is derated hard',
    `factor ${h1bs.hotStrengthFactor}`);
  check(effectiveThreshold(h1bs, false) < between,
    'its effective threshold has fallen below a pressure it used to hold');
  check(h1bs.ruptureCandidate !== undefined,
    'so the hot wall records a rupture candidate at a pressure the cold one survived');

  // The refined step commits it (same gate as test-rupture-gate)
  const h2 = op.applyConstraints(h1, 0.01);
  check(!!h2.burstStates!.get(NODE)!.isBurst,
    'and ruptures once the crossing survives a refined step');
  const ev = (h2.pendingEvents ?? []).find(e => e.type === 'component-burst');
  check(!!ev && (ev.data as any)?.hotStrengthFactor !== undefined,
    'the burst event carries the knockdown, so a post-mortem can tell ' +
    'overpressure from loss of strength');

  // Creep must NOT see the derated ratio - the Larson-Miller fits already
  // carry temperature, and double-counting it would shorten every creep life.
  // Pin it by construction: the stress ratio the creep branch uses is
  // gauge/burstPressure, so the cold threshold has to survive the step
  // unmodified for that to hold.
  check(h2.burstStates!.get(NODE)!.burstPressure === coldBurst ||
    h2.burstStates!.get(NODE)!.isCreepRupture === true,
    'the stored cold burst pressure is not overwritten by the derating',
    `stored ${h2.burstStates!.get(NODE)!.burstPressure} vs cold ${coldBurst}`);
}

console.log('\nCOLLAPSE DERATES ON ITS OWN CURVES');
{
  // A collapse pressure is min(elastic buckling, hoop yield), and those two
  // branches weaken along DIFFERENT Eurocode curves - the modulus ratio and
  // the yield ratio - neither of which is the ultimate ratio the burst path
  // uses. Before the split, the combined cold minimum was multiplied by the
  // ultimate ratio, a curve belonging to neither of its own failure modes.
  const op = new BurstCheckOperator();
  const s = fresh();
  const bs = s.burstStates!.get(NODE)!;
  const material = bs.material ?? 'low-alloy-steel';

  check(bs.collapseElasticPressure !== undefined && bs.collapseYieldPressure !== undefined,
    'a wall with real geometry records both collapse branches, not just their minimum');
  check(near(bs.collapsePressure,
    Math.min(bs.collapseElasticPressure!, bs.collapseYieldPressure!), 1),
    'and collapsePressure is still exactly that minimum, so nothing downstream moved');

  // Hot: each branch carries its own factor. 600 C carbon steel keeps 0.31 of
  // its modulus and 0.47 of its yield (EN 1993-1-2 Table 3.1), so the two are
  // derated differently and the minimum is taken AFTER.
  const T = 873.15; // 600 C
  s.thermalNodes.get(`${bs.componentId}-wall`)!.temperature = T;
  s.flowNodes.get(NODE)!.fluid.pressure = 15e5;
  const hot = op.applyConstraints(s, 0.1);
  const hbs = hot.burstStates!.get(NODE)!;
  const kE = modulusRetentionFactor(material, T);
  const kY = yieldRetentionFactor(material, T);
  const kU = hotStrengthFactor(material, T);
  const expected = Math.min(
    hbs.collapseElasticPressure! * kE, hbs.collapseYieldPressure! * kY);
  console.log(`      at 600 C: k_E ${kE}, k_y ${kY}, k_ultimate ${kU}`);
  check(hbs.hotCollapsePressure !== undefined,
    'the operator writes the hot collapse threshold every accepted step');
  check(near(hbs.hotCollapsePressure!, expected, 1),
    'it is min(elastic*k_E, yield*k_y) - each branch on its own curve',
    `got ${hbs.hotCollapsePressure}, expected ${expected}`);
  check(near(effectiveThreshold(hbs, true), hbs.hotCollapsePressure!, 1),
    'and that is what the collapse check compares against');
  check(kE !== kY,
    'the two curves genuinely differ at this temperature, or the split proves nothing');
  // tan-3 is a thick-walled tank, so its YIELD branch governs both cold and
  // hot, and for carbon steel k_y happens to equal the hotStrength row (both
  // were sourced from Table 3.1's k_y,theta - see materials.ts). So on THIS
  // wall the new number coincides with the old one, which is the right answer
  // and not evidence of anything. What the split buys is checkable on the
  // branch that does NOT govern here: the elastic branch is now derated by
  // k_E, and k_E is less than half k_y at 600 C.
  const governing = hbs.collapseYieldPressure! < hbs.collapseElasticPressure!
    ? 'yield' : 'elastic';
  console.log(`      tan-3's governing collapse branch is ${governing} ` +
    `(elastic ${(hbs.collapseElasticPressure! / 1e5).toFixed(1)} bar, ` +
    `yield ${(hbs.collapseYieldPressure! / 1e5).toFixed(1)} bar)`);
  check(near(hbs.hotCollapsePressure!,
    hbs.collapseYieldPressure! * kY, 1) && governing === 'yield',
    'on a thick tank the yield branch governs, so this wall derates on k_y');
  check(hbs.collapseElasticPressure! * kE < hbs.collapseElasticPressure! * kU * 0.7,
    'and a buckling-governed wall would now be derated more than 30% harder ' +
    'than the ultimate curve used to allow - that is what the split changes',
    `k_E ${kE} vs k_ultimate ${kU}`);

  // Burst is unchanged and must stay on the ultimate curve: burst pressure is
  // DEFINED in this model as the wall reaching ultimate strength.
  check(near(effectiveThreshold(hbs, false), hbs.burstPressure * kU, 1),
    'burst still derates on the ultimate ratio, which is correct for it');

  // A pre-split saved state (no branches) must still behave: derate by the
  // smaller of the two factors rather than invent a split.
  const legacy = { ...hbs };
  delete legacy.collapseElasticPressure;
  delete legacy.collapseYieldPressure;
  check(near(hotCollapseThreshold(legacy, T), hbs.collapsePressure * Math.min(kE, kY), 1),
    'a state saved before the split is derated by the more conservative curve');
}

console.log('\nBLOWOUT PANELS');
{
  // Two rooms joined by a panel. The panel is rated at 0.5 bar differential.
  // The thickness is the authority and the rating follows it (the factory
  // refuses a pair that disagree), so derive the rating rather than guess it.
  const ROOM_WALL = 1.0;
  const roomSpec = {
    shape: 'rectangle' as const, width: 10, length: 10, height: 10,
    steelFraction: 0.05, steelForm: 'rebar' as const, nqa1: true, label: 'room',
  };
  const ROOM_RATING = buildingRatingForWall(roomSpec, ROOM_WALL);

  const room = (id: string, x: number) => ([id, {
    id, type: 'building', label: id, position: { x, y: 100 }, rotation: 0, elevation: 0,
    shape: 'rectangle', width: 10, length: 10, height: 10,
    wallThickness: ROOM_WALL, steelFraction: 0.05, steelForm: 'rebar', pressureRating: ROOM_RATING,
    fillLevel: 0, nqa1: true,
    initialNcg: { N2: 0.78, O2: 0.21, Ar: 0.009 },
    fluid: { temperature: 300, pressure: 101325, phase: 'vapor', quality: 1, flowRate: 0 },
    ports: [{ id: `${id}-a`, position: { x: 5, y: 0 }, direction: 'both' },
            { id: `${id}-b`, position: { x: -5, y: 0 }, direction: 'both' }],
  }] as [string, any]);

  const PANEL_DP = 0.5e5;
  const plant = {
    components: [
      room('rm-1', 40), room('rm-2', 60),
      ['pnl-1', {
        id: 'pnl-1', type: 'valve', label: 'Blowout Panel',
        position: { x: 50, y: 100 }, rotation: 0, elevation: 5,
        diameter: 1.0, opening: 0, valveType: 'blowout',
        blowoutDifferential: PANEL_DP, pressureRating: 2, nqa1: true,
        ports: [{ id: 'pnl-1-in', position: { x: -0.5, y: 0 }, direction: 'both' },
                { id: 'pnl-1-out', position: { x: 0.5, y: 0 }, direction: 'both' }],
      }] as [string, any],
    ],
    connections: [
      { fromComponentId: 'rm-1', fromPortId: 'rm-1-a', toComponentId: 'pnl-1', toPortId: 'pnl-1-in',
        fromElevation: 5, toElevation: 5, flowArea: 0.8, length: 1 },
      { fromComponentId: 'pnl-1', fromPortId: 'pnl-1-out', toComponentId: 'rm-2', toPortId: 'rm-2-b',
        fromElevation: 5, toElevation: 5, flowArea: 0.8, length: 1 },
    ],
  };

  const build = () => {
    const log = console.log;
    console.log = () => {};
    try { return buildSimFromPlantJson(JSON.parse(JSON.stringify(plant))); }
    finally { console.log = log; }
  };

  const sim = build();
  const panel = sim.state.components.valves.get('pnl-1');
  check(!!panel?.blowout, 'the panel builds with a blowout config');
  check(panel?.blowout?.fromNodeId === 'rm-1' && panel?.blowout?.toNodeId === 'rm-2',
    'and knows BOTH rooms it separates, not one sensed node',
    `from=${panel?.blowout?.fromNodeId} to=${panel?.blowout?.toNodeId}`);
  check(panel?.blowoutOpen !== true, 'it starts intact');

  // A panel is structure, not an instrument: the pressure it actually goes at
  // scatters about its rating, the same way a wall's burst pressure does. So
  // the rating must be remembered separately, and two identical panels must
  // not let go at the same instant.
  check(panel?.blowout?.ratedDifferential === PANEL_DP,
    'the panel remembers its RATED differential',
    `got ${panel?.blowout?.ratedDifferential}`);
  check(panel?.blowout?.differential !== PANEL_DP,
    'but the one it has is a draw about that, not the nameplate figure',
    `got ${panel?.blowout?.differential}`);
  check(Math.abs(Math.log((panel?.blowout?.differential ?? 0) / PANEL_DP)) < 0.5,
    'and the draw is a modest one, not a different device',
    `scatter ${panel?.blowout?.scatter}`);
  {
    // Two panels in one plant: different draws
    const twoPanel = JSON.parse(JSON.stringify(plant));
    const second = JSON.parse(JSON.stringify(
      twoPanel.components.find((c: [string, any]) => c[0] === 'pnl-1')));
    second[0] = 'pnl-2';
    second[1].id = 'pnl-2';
    second[1].ports = [
      { id: 'pnl-2-in', position: { x: -0.5, y: 0 }, direction: 'both' },
      { id: 'pnl-2-out', position: { x: 0.5, y: 0 }, direction: 'both' },
    ];
    twoPanel.components.push(second);
    (twoPanel.components.find((c: [string, any]) => c[0] === 'rm-1')![1] as any)
      .ports.push({ id: 'rm-1-c', position: { x: 5, y: 2 }, direction: 'both' });
    (twoPanel.components.find((c: [string, any]) => c[0] === 'rm-2')![1] as any)
      .ports.push({ id: 'rm-2-c', position: { x: -5, y: 2 }, direction: 'both' });
    twoPanel.connections.push(
      { fromComponentId: 'rm-1', fromPortId: 'rm-1-c', toComponentId: 'pnl-2', toPortId: 'pnl-2-in',
        fromElevation: 5, toElevation: 5, flowArea: 0.8, length: 1 },
      { fromComponentId: 'pnl-2', fromPortId: 'pnl-2-out', toComponentId: 'rm-2', toPortId: 'rm-2-c',
        fromElevation: 5, toElevation: 5, flowArea: 0.8, length: 1 });
    const log = console.log;
    console.log = () => {};
    let s2;
    try { s2 = buildSimFromPlantJson(twoPanel); } finally { console.log = log; }
    const a = s2.state.components.valves.get('pnl-1')!.blowout!;
    const b = s2.state.components.valves.get('pnl-2')!.blowout!;
    check(a.differential !== b.differential,
      'two identical panels in one plant do not go at the same pressure',
      `${a.differential} vs ${b.differential}`);
    check(a.ratedDifferential === b.ratedDifferential,
      'though they share a rating');
  }

  const ctl = new ControlSystemOperator();

  // Both rooms rise together: a differential-sensed panel must NOT open. This
  // is the case an absolute-pressure relief valve would get wrong, and the
  // reason the part senses a difference at all.
  {
    const s = build();
    s.state.flowNodes.get('rm-1')!.fluid.pressure = 3e5;
    s.state.flowNodes.get('rm-2')!.fluid.pressure = 3e5;
    const out = ctl.applyConstraints(s.state, 0.1);
    check(out.components.valves.get('pnl-1')!.blowoutOpen !== true,
      'two rooms at 3 bar together leave the panel between them shut');
  }

  // A differential below the rating: still shut
  {
    const s = build();
    s.state.flowNodes.get('rm-1')!.fluid.pressure = 101325 + 0.4e5;
    const out = ctl.applyConstraints(s.state, 0.1);
    check(out.components.valves.get('pnl-1')!.blowoutOpen !== true,
      '0.4 bar across a 0.5 bar panel does not open it');
  }

  // Past the rating: it lets go, announces it, and strokes open
  {
    const s = build();
    s.state.flowNodes.get('rm-1')!.fluid.pressure = 101325 + 0.6e5;
    let st = ctl.applyConstraints(s.state, 0.1);
    const v = st.components.valves.get('pnl-1')!;
    check(v.blowoutOpen === true, '0.6 bar across it does open it');
    check((st.pendingEvents ?? []).some(e => e.message.includes('BLOWOUT PANEL')),
      'and says so - a panel letting go is an event worth seeing');
    check(v.position > 0 && v.position < 1,
      'it strokes rather than stepping open, so the flow solve sees a ramp',
      `position ${v.position}`);

    // It must NOT reseat when the differential goes away: it tore.
    st.flowNodes.get('rm-1')!.fluid.pressure = 101325;
    st.flowNodes.get('rm-2')!.fluid.pressure = 101325;
    for (let i = 0; i < 10; i++) st = ctl.applyConstraints(st, 0.1);
    const after = st.components.valves.get('pnl-1')!;
    check(after.blowoutOpen === true,
      'equalising the rooms does not un-tear it - a panel is not a spring');
    check(near(after.position, 1, 1e-9),
      'and it ends fully open',
      `position ${after.position}`);
  }

  // Reverse differential: a panel does not know which way its designer
  // expected the pressure, so the other side must open it too
  {
    const s = build();
    s.state.flowNodes.get('rm-2')!.fluid.pressure = 101325 + 0.6e5;
    const out = ctl.applyConstraints(s.state, 0.1);
    check(out.components.valves.get('pnl-1')!.blowoutOpen === true,
      'a reverse differential opens it as well');
  }
}

console.log('\nPER-FACE BUILDING THICKNESS');
{
  // A synthetic shield structure, not any real one: a 20 m cube of lightly
  // reinforced concrete. Round numbers on purpose - the point of the fixture
  // is the ORDERING the per-face model has to produce, and a cube makes every
  // face span the same 20 m so only the thicknesses can decide which goes.
  const base = {
    shape: 'rectangle' as const, width: 20, length: 20, height: 20,
    steelFraction: 0.02, steelForm: 'rebar' as const, nqa1: true, label: 'cavity',
  };
  const walls = (wall: number, roof: number) =>
    ({ wall, roof, wallArea: 0, roofArea: 0, steelVolume: 0, concreteVolume: 0 });

  // Uniform: the fallback wall and roof are used, and the answer is unchanged
  const uniform = buildingBurstFace(base, walls(2.0, 2.0), 1);
  check(uniform.pressure > 1e5, 'a uniform cavity on thick walls holds more than a bar',
    `${(uniform.pressure / 1e5).toFixed(2)} bar, face ${uniform.face}`);
  check(uniform.mode === 'shear',
    'and gives way in SHEAR at its supports, not in bending - at 2 m over a 20 m ' +
    'span it is a deep member, and shear capacity grows only linearly with thickness ' +
    'where flexure grows as its square',
    `got ${uniform.mode}`);

  // Now the case this exists for: a thin ceiling slab over thick shielding
  // walls, and the walls not all alike either. The THIN face must govern, and
  // it must be named - averaging it away is exactly the error being prevented.
  const stepped = {
    ...base,
    faceThickness: { north: 2.5, south: 1.2, east: 2.0, west: 2.0, roof: 0.9 },
  };
  const first = buildingBurstFace(stepped, walls(2.0, 2.0), 1);
  check(first.face === 'roof', 'the thin ceiling is the face that goes, not a wall',
    `got ${first.face}`);
  check(first.pressure < 0.6 * uniform.pressure,
    'and it holds a fraction of what the averaged wall claimed - roughly the ' +
    'thickness ratio, since shear is linear in thickness where flexure was quadratic',
    `${(first.pressure / 1e5).toFixed(2)} vs ${(uniform.pressure / 1e5).toFixed(2)} bar`);

  // A face left out falls back, so nothing has to be filled in. With the
  // walls omitted they take the 2.0 m fallback, which is thicker than every
  // wall above except the north one - and since the 0.9 m roof governs in
  // both, the burst pressure must be the same number.
  const partial = { ...base, faceThickness: { roof: 0.9 } };
  check(Math.abs(buildingBurstFace(partial, walls(2.0, 2.0), 1).pressure - first.pressure) < 1,
    'leaving the walls out falls back to the single wall thickness');

  // Thickening the governing face must RAISE the burst pressure, and hand the
  // title to whatever is next weakest - here the 1.2 m south wall
  const thickRoof = { ...stepped, faceThickness: { ...stepped.faceThickness, roof: 2.0 } };
  const next = buildingBurstFace(thickRoof, walls(2.0, 2.0), 1);
  check(next.pressure > first.pressure, 'thickening the ceiling raises the burst pressure');
  check(next.face === 'south', 'and the thinnest remaining wall is next in line',
    `got ${next.face}`);

  // No face may make the building stronger by getting thinner
  for (const face of ['north', 'south', 'east', 'west', 'roof'] as const) {
    const thin = { ...stepped, faceThickness: { ...stepped.faceThickness, [face]: 0.3 } };
    check(buildingBurstFace(thin, walls(2.0, 2.0), 1).pressure <= first.pressure + 1,
      `thinning the ${face} face cannot strengthen the building`);
  }

  // Past the quarter-span limit the plate formulas do not hold - and the
  // answer is now SHEAR rather than a refusal. A quarter of this cube's 20 m
  // span is 5 m, so a 9 m face is well past it, and used to throw.
  {
    const deep = buildingBurstFace({ ...base, faceThickness: { roof: 9 } }, walls(2.0, 2.0), 1);
    check(deep.pressure > 0 && isFinite(deep.pressure),
      'a face thicker than a quarter of its span gets an answer, not a refusal',
      `${(deep.pressure / 1e5).toFixed(2)} bar`);
    check(deep.mode === 'shear',
      'and that answer is shear-governed, which is what a deep member does');
  }

  // The crossover has to be smooth: no step where the governing mechanism
  // changes hands, or a wall a millimetre thicker could be weaker. Sweep the
  // thickness through the crossover and require the capacity to rise
  // monotonically and continuously.
  {
    // Stepped MULTIPLICATIVELY, because the two regimes have different powers:
    // flexure goes as t^2 and shear as t, so a fixed step in metres is a huge
    // relative step at the thin end and would look like a jump when it is only
    // a steep curve. A 2% step in thickness can raise capacity by at most 2%
    // squared in the worst (flexural) regime, so anything past 5% is a genuine
    // discontinuity.
    let worst = '';
    let prev = 0;
    for (let t = 0.05; t <= 6; t *= 1.02) {
      const p = buildingBurstFace(
        { ...base, faceThickness: { north: t, south: t, east: t, west: t, roof: t } },
        walls(t, t), 1).pressure;
      if (p < prev - 1e-6) { worst = `a ${t.toFixed(3)} m wall is weaker than the one below it`; break; }
      if (prev > 0 && p > prev * 1.05) {
        worst = `a step at ${t.toFixed(3)} m: ${prev.toFixed(0)} -> ${p.toFixed(0)} Pa`;
        break;
      }
      prev = p;
    }
    check(worst === '', 'capacity rises smoothly and monotonically across the crossover', worst);
  }

  // Shear must scale the way the mechanism says: linearly with thickness, and
  // inversely with span. Both are the load path, not a fit.
  {
    const at = (t: number, side: number) => buildingBurstFace(
      { ...base, width: side, length: side, faceThickness: { roof: t } },
      walls(t, t), 1).pressure;
    check(Math.abs(at(2, 20) / at(1, 20) - 2) < 0.02,
      'doubling a sheared face\'s thickness doubles what it holds',
      `ratio ${(at(2, 20) / at(1, 20)).toFixed(3)}`);
    check(Math.abs(at(1, 10) / at(1, 20) - 2) < 0.02,
      'and halving its span doubles it too',
      `ratio ${(at(1, 10) / at(1, 20)).toFixed(3)}`);
  }
}

console.log('\nWALL SEGMENTATION THROUGH THICKNESS');
{
  const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);

  // Thin metal diffuses right through on these timescales, so one node is
  // exact and must stay one node - nothing calibrated against an RPV or a
  // tank wall may move because buildings needed meshing.
  for (const [label, t] of [['SG tube', 0.0045], ['tank wall', 0.05], ['RPV shell', 0.095]] as [string, number][]) {
    const s = wallSegmentThicknesses(t, 'carbon-steel', 500);
    check(s.length === 1, `${label} stays a single node`, `got ${s.length}`);
  }

  // A shielding wall must not be: lumped whole it is isothermal, which is the
  // error this exists to remove.
  const cavity = wallSegmentThicknesses(2.1, 'concrete', 350);
  check(cavity.length > 1, 'a 2.1 m concrete wall is divided', `got ${cavity.length}`);
  check(Math.abs(sum(cavity) - 2.1) < 1e-9,
    'and its slices add back up to the wall', `got ${sum(cavity)}`);
  check(cavity[0] < 0.01,
    'with a skin thin enough to follow a fast transient',
    `first slice ${(cavity[0] * 1000).toFixed(1)} mm`);
  check(cavity[cavity.length - 1] > 0.5 * 2.1,
    'and the far field carried as one node, since it never moves',
    `last slice ${(cavity[cavity.length - 1] * 1000).toFixed(0)} mm`);

  // Monotonically coarsening outward: resolution belongs at the surface,
  // where the gradient is
  let coarsens = true;
  for (let i = 1; i < cavity.length - 1; i++) if (cavity[i] < cavity[i - 1]) coarsens = false;
  check(coarsens, 'slices coarsen outward, never the reverse');

  // Conservation across materials and thicknesses, including the awkward
  // sizes either side of the single-node criterion
  for (const material of ['concrete', 'carbon-steel'] as const) {
    for (const t of [0.01, 0.05, 0.1, 0.2, 0.45, 1.0, 2.1, 8.5]) {
      const s = wallSegmentThicknesses(t, material, 400);
      check(Math.abs(sum(s) - t) < 1e-9 && s.every(x => x > 0),
        `${material} ${t} m: ${s.length} positive slices spanning the wall`,
        `sum ${sum(s)}`);
    }
  }

  // A wall with no thickness has nothing to divide - refuse rather than
  // return an empty mesh that would silently drop the wall
  let threw = '';
  try { wallSegmentThicknesses(0, 'concrete', 300); } catch (e) { threw = (e as Error).message; }
  check(threw.includes('nothing to divide'), 'a zero-thickness wall is refused');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
