"""
How water under pressure departs from the saturation line, from IAPWS-95.
Writes src/simulation/liquid-table.ts, which water-properties-v4.ts reads.

    pip install iapws && python scripts/build-liquid-table.py

Each row starts from saturated water at Ts and squeezes it at constant internal
energy. With y = (density / saturated density) - 1 it fits
    P - Psat = K1 y + K2 y^2 + K3 y^3      (MPa)
    T - Ts   = t1 y + t2 y^2               (K)
over the first 45 MPa. It prints how far each fit is from the tables.
"""
from pathlib import Path
import numpy as np
from iapws import IAPWS95

T_LOW, T_HIGH, ROWS = 273.16, 646.0, 61
OVER = (0.05, 0.2, 1, 3, 6, 10, 14, 18, 24, 32, 45)  # MPa over saturation


def squeezed(Ts):
    """[y, P - Psat, T - Ts] of water with the energy of saturated water at Ts."""
    sat = IAPWS95(T=Ts, x=0)

    def at(y, T):
        rho = sat.rho * (1 + y)
        for _ in range(30):
            w = IAPWS95(T=T, rho=rho)
            step = (sat.u - w.u) / w.cv
            T += step
            if abs(step) < 1e-9:
                break
        return IAPWS95(T=T, rho=rho).P - sat.P, T

    points, y0, p0, y, T = [], 0.0, 0.0, 1e-5, Ts
    for over in OVER:
        for _ in range(40):
            p, T = at(y, T)
            if abs(p - over) < 1e-7:
                break
            y, y0, p0 = y + (over - p) * (y - y0) / (p - p0), y, p
        points.append((y, p, T - Ts))
        y0, p0, y = y, p, y * 1.2
    return np.array(points)


rows = []
for Ts in np.linspace(T_LOW, T_HIGH, ROWS):
    y, dP, dT = squeezed(Ts).T
    A = np.vander(y, 3, increasing=True)
    k = np.linalg.lstsq(A * (y / dP)[:, None], np.ones_like(y), rcond=None)[0]
    t = np.linalg.lstsq(A[:, :2], dT / y, rcond=None)[0]
    rows.append([*k, *t])
    print(f'{Ts:7.2f} K: pressure within {100 * np.max(np.abs(A @ k * y / dP - 1)):.3f}%, '
          f'temperature within {np.max(np.abs(A[:, :2] @ t * y - dT)):.3f} K')

body = ',\n'.join('  [' + ', '.join(f'{x:.6g}' for x in r) + ']' for r in rows)
(Path(__file__).parent.parent / 'src' / 'simulation' / 'liquid-table.ts').write_text(f'''/**
 * How water under pressure departs from the saturation line (IAPWS-95). Made by
 * scripts/build-liquid-table.py: change it there.
 *
 * A row is saturated water at one temperature Ts, squeezed at constant internal
 * energy: with y = (density / saturated density) - 1,
 *   P - Psat = K1 y + K2 y^2 + K3 y^3  (MPa),   T - Ts = t1 y + t2 y^2  (K).
 * Rows are evenly spaced in Ts from LIQUID_T_LOW to LIQUID_T_HIGH.
 */
export const LIQUID_T_LOW = {T_LOW};
export const LIQUID_T_HIGH = {T_HIGH};
/** K1, K2, K3, t1, t2 */
export const LIQUID_ROWS: ReadonlyArray<readonly number[]> = [
{body},
];
''')
