"""
More rows in the saturation table where it was coarse.

WHY. The runtime joins the table's rows by straight lines in T. Below 500 K the
rows were 2.29 K apart, and over that distance the vapour pressure and volume
curve a good deal when it is cold: a wet mixture read up to 0.65% high in
pressure, and the slope of its pressure stepped by up to 15% at each row, so
what the flow solve expected of a cold wet node and what the table then gave it
differed by up to 13%. Both shrink with the spacing, the pressure error as its
square. Joining the rows by the logarithm of pressure instead was tried, and
halves the error only: the other half is in v_g(T), which sets the temperature
a mixture is found at.

WHAT. Every interval wider than 2 K is cut in 8, from the same IAPWS-IF97. The
rows above 500 K are close enough already, and the last few before the critical
point are best left alone (u_f turns back there; see water-properties-v4.ts).

COMPATIBILITY. Existing rows are carried through unchanged. Before writing,
every one of them is recomputed and has to agree to 1e-9.

AFTERWARDS run build-uv-grid-v13-saturation-patch.py: the vapour grid has to
hold every row of this table.

Usage: python scripts/densify-saturation-dome.py   (needs iapws)
Writes public/saturation_dome_iapws.json and the scripts/ copy in place.
"""

import json
from pathlib import Path

from iapws import IAPWS97

HERE = Path(__file__).parent
PATHS = [HERE.parent / 'public' / 'saturation_dome_iapws.json', HERE / 'saturation_dome_iapws.json']
WIDER_THAN = 2.0   # K
PARTS = 8


def row(T):
    f, g = IAPWS97(T=T, x=0), IAPWS97(T=T, x=1)
    return {'T_K': T, 'T_C': T - 273.15, 'P_MPa': f.P, 'u_f': f.u, 'v_f': f.v, 'h_f': f.h,
            'u_g': g.u, 'v_g': g.v, 'h_g': g.h}


def main():
    dome = json.loads(PATHS[0].read_text())
    rows = dome['raw_data']
    worst = max(abs(row(r['T_K'])[k] / r[k] - 1) for r in rows
                for k in ('P_MPa', 'v_f', 'u_g', 'v_g'))
    print(f'Self-check on {len(rows)} existing rows: worst difference {worst:.1e}')
    if worst > 1e-9:
        raise SystemExit('REFUSING: IF97 does not reproduce the existing table')

    out = [rows[0]]
    for a, b in zip(rows, rows[1:]):
        width = b['T_K'] - a['T_K']
        if width > WIDER_THAN:
            out += [row(a['T_K'] + k / PARTS * width) for k in range(1, PARTS)]
        out.append(b)
    if len(out) == len(rows):
        raise SystemExit(f'REFUSING: no two rows are more than {WIDER_THAN} K apart')
    dome['raw_data'] = out
    for path in PATHS:   # public/ in the browser, scripts/ in Node
        path.write_text(json.dumps(dome, indent=2), newline='\n')
    print(f'{len(rows)} rows -> {len(out)}')


if __name__ == '__main__':
    main()
