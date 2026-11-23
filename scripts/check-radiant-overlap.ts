/**
 * A radiant surface exchanges over the height it actually faces.
 *
 * `radiantSurface.height` is a declared extent, and both ends of the pair
 * move independently - a vessel re-sourced from a drawing, a panel bank
 * re-stacked on a different floor. A declared height that matched once does
 * not stay matched, and the failure is silent and one-directional: the
 * surface keeps exchanging over metal that is no longer there, which shows up
 * as passive cooling that is too strong rather than as an error.
 *
 * So the factory clamps the exchange to the vertical overlap. These tests pin
 * that from both sides, and pin that a pair with no overlap at all is
 * reported rather than quietly given a heat path.
 */
import { buildSimFromPlantJson, test, assert, assertBetween, report } from './lib/sim-harness';

const SIGMA_AREA = (rIn: number, rOut: number, h: number, eIn: number, eOut: number) =>
  (2 * Math.PI * rIn * h) / (1 / eIn + (rIn / rOut) * (1 / eOut - 1));

/** A vessel with a cooling panel around it, both ends placed explicitly. */
function plant(vesselElevation: number, vesselHeight: number, panelElevation: number,
               panelHeight: number, declaredHeight: number) {
  return {
    components: [
      ['rv-1', {
        id: 'rv-1', type: 'reactorVessel', label: 'Vessel',
        position: { x: 0, y: 0 }, rotation: 0, elevation: vesselElevation,
        innerDiameter: 4.0, wallThickness: 0.1, height: vesselHeight, pressureRating: 70,
        fillLevel: 0, barrelDiameter: 3.0, barrelThickness: 0.05,
        barrelBottomGap: 1, barrelTopGap: 1,
        fluid: { temperature: 550, pressure: 6e6, phase: 'vapor', quality: 1, flowRate: 0 },
        initialNcg: { He: 60 },
      }],
      ['panel-1', {
        id: 'panel-1', type: 'tank', label: 'Panel',
        position: { x: 0, y: 0 }, rotation: 0, elevation: panelElevation,
        width: 0.7, height: panelHeight, wallThickness: 0.006, pressureRating: 16,
        fillLevel: 1,
        fluid: { temperature: 320, pressure: 3e5, phase: 'liquid', quality: 0, flowRate: 0 },
        radiantSurface: {
          facesComponentId: 'rv-1', diameter: 6.0, height: declaredHeight,
          emissivity: 0.6, facingEmissivity: 0.7, thickness: 0.006, hydraulicDiameter: 0.06,
        },
      }],
    ],
    connections: [],
  } as any;
}

const R_IN = 4.0 / 2 + 0.1, R_OUT = 3.0;
const link = (s: any) => s.thermalConnections.find((c: any) => /^radiation-/.test(c.id));

test('a surface inside what it faces exchanges over its whole declared height', () => {
  // Panel 10-20 m around a vessel 5-25 m: the panel is the shorter one
  const s = buildSimFromPlantJson(plant(5, 20, 10, 10, 10)).state;
  const l = link(s);
  assert(!!l, 'the pair must have a radiation link');
  const want = SIGMA_AREA(R_IN, R_OUT, 10, 0.7, 0.6);
  assertBetween(l.radiationCoeff, 0.99 * want, 1.01 * want, 'effective area, full overlap (m2)');
});

test('a surface reaching past what it faces exchanges only over the overlap', () => {
  // Panel 10-30 m around a vessel 5-20 m: only 10-20 m faces metal
  const s = buildSimFromPlantJson(plant(5, 15, 10, 20, 20)).state;
  const l = link(s);
  assert(!!l, 'the pair must have a radiation link');
  const overlap = SIGMA_AREA(R_IN, R_OUT, 10, 0.7, 0.6);
  const declared = SIGMA_AREA(R_IN, R_OUT, 20, 0.7, 0.6);
  assertBetween(l.radiationCoeff, 0.99 * overlap, 1.01 * overlap, 'effective area, clamped (m2)');
  assert(l.radiationCoeff < 0.6 * declared,
    `clamping must actually bite: got ${l.radiationCoeff.toFixed(1)} against ${declared.toFixed(1)} m2 declared`);
});

test('a pair that does not overlap gets no heat path', () => {
  // Panel 40-50 m, vessel 5-20 m: nothing faces anything
  const s = buildSimFromPlantJson(plant(5, 15, 40, 10, 10)).state;
  assert(!link(s), 'surfaces that do not face each other must not be given a radiation link');
});

report('Radiant Overlap Suite');
